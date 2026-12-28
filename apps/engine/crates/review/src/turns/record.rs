//! How the changes of a turn are kept.
//!
//! As patches in the engine's database, not as Git objects. Objects would need
//! a ref per turn to survive a garbage collection, which every `git log --all`
//! and push of all refs would show, and they would be gone with the
//! repository. A patch is smaller than the versions it was made from, and the
//! conversation can show it for as long as the conversation exists.

use crate::changes::{ChangedFile, Changes, Details, Patch};
use base::{Error, Millis, Result, SessionId};
use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use git::Oid;
use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    path::PathBuf,
    sync::Arc,
};
use store::{Connection, OptionalExtension, Outcome, Row, Transaction, params};

/// Compressed patches of one turn. More is generated code nobody reads here.
const MOST_PATCHES: usize = 8 * 1024 * 1024;
/// Protects against a damaged record, not a limit anyone should meet.
const LARGEST_PART: u64 = 256 * 1024 * 1024;

/// The checkout when a turn began.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Before {
    pub root: PathBuf,
    /// `None` when the state was not saved before the agent started.
    #[serde(with = "id")]
    pub tree: Option<Oid>,
    #[serde(with = "id")]
    pub head: Option<Oid>,
    /// A merge was going on, so what it brought in was there already.
    pub merging: bool,
    /// Files that could not be read.
    pub skipped: Vec<String>,
}

mod id {
    use super::Oid;
    use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error};

    pub fn serialize<S: Serializer>(id: &Option<Oid>, ser: S) -> Result<S::Ok, S::Error> {
        id.map(|id| id.to_string()).serialize(ser)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Oid>, D::Error> {
        let text = Option::<String>::deserialize(de)?;
        text.map(|text| text.parse().map_err(D::Error::custom)).transpose()
    }
}

/// What came out of a turn.
#[derive(Default)]
pub struct Finding {
    /// `None` when it is not known; the notice says why.
    pub files: Option<Files>,
    pub shared: bool,
    pub notice: Option<String>,
}

/// Changed files and their patches, ready to be written.
#[derive(Default)]
pub struct Files {
    list: Vec<Kept>,
    patches: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct Kept {
    #[serde(flatten)]
    file: ChangedFile,
    /// Where its patch is: first byte and length.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    at: Option<(usize, usize)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<Arc<str>>,
}

impl Files {
    pub fn add(&mut self, file: ChangedFile, patch: &str, note: Option<String>) -> Result<()> {
        let mut note = note.map(Arc::from);
        let mut at = None;
        if !patch.is_empty() {
            let packed = pack(patch.as_bytes())?;
            if self.patches.len() + packed.len() <= MOST_PATCHES {
                at = Some((self.patches.len(), packed.len()));
                self.patches.extend(packed);
            } else {
                note = Some("This turn changed too much to keep every difference.".into());
            }
        }
        self.list.push(Kept { file, at, note });
        Ok(())
    }
}

/// Where a patch is kept.
#[derive(Clone, Copy, Debug)]
pub struct PatchAt {
    row: i64,
    start: usize,
    length: usize,
}

/// A finished turn as read back.
#[derive(Clone, Debug)]
pub struct Net {
    /// Tells this capture from any other.
    pub version: [i64; 2],
    pub changes: Option<Changes>,
    pub notice: Option<String>,
}

/// Says nothing if the turn is over already: a slow scan can end after it.
pub fn begin(db: &Transaction<'_>, session: SessionId, turn: &str, before: &Before) -> Outcome<()> {
    db.prepare_cached(
        "INSERT INTO turn_change (session_id, turn_id, before, at)
         SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM session WHERE id = ?1)
         ON CONFLICT (session_id, turn_id) DO UPDATE SET before = excluded.before, at = excluded.at
           WHERE turn_change.before IS NOT NULL",
    )?
    .execute(params![session.get(), turn, serde_json::to_string(before)?, Millis::now().0])?;
    Ok(())
}

pub fn finish(
    db: &Transaction<'_>,
    session: SessionId,
    turn: &str,
    item: Option<&str>,
    packed: &Packed,
) -> Outcome<()> {
    // Without an item, the prompt may know which one it became.
    db.prepare_cached(
        "INSERT INTO turn_change (session_id, turn_id, item_id, at, shared, notice, files, patches)
         SELECT ?1, ?2, coalesce(?3, (SELECT item_id FROM prompt WHERE id = ?2)), ?4, ?5, ?6, ?7, ?8
         WHERE EXISTS (SELECT 1 FROM session WHERE id = ?1)
         ON CONFLICT (session_id, turn_id) DO UPDATE SET
           item_id = excluded.item_id, before = NULL, at = excluded.at, shared = excluded.shared,
           notice = excluded.notice, files = excluded.files, patches = excluded.patches",
    )?
    .execute(params![
        session.get(),
        turn,
        item,
        Millis::now().0,
        packed.shared,
        packed.notice,
        packed.files,
        Some(&packed.patches).filter(|patches| !patches.is_empty()),
    ])?;
    Ok(())
}

/// A finding as it is stored.
pub struct Packed {
    files: Option<Vec<u8>>,
    patches: Vec<u8>,
    shared: bool,
    notice: Option<String>,
}

impl Finding {
    /// The checkout was compared and is the same.
    pub fn is_empty(&self) -> bool {
        self.files.as_ref().is_some_and(|files| files.list.is_empty())
    }

    /// Done before writing, because every other writer waits for a write.
    pub fn pack(self) -> Result<Packed> {
        let Self { files, shared, notice } = self;
        let list = files.as_ref().map(|files| match files.list.is_empty() {
            true => Ok(Vec::new()),
            false => pack(&serde_json::to_vec(&files.list)?),
        });
        let patches = files.map(|files| files.patches).unwrap_or_default();
        Ok(Packed { files: list.transpose()?, patches, shared, notice })
    }
}

/// Beginnings of turns that never took place. A turn that is only slow to be
/// compared writes its row anew.
pub fn forget_others(db: &Transaction<'_>, session: SessionId) -> Outcome<()> {
    db.prepare_cached("DELETE FROM turn_change WHERE session_id = ?1 AND before IS NOT NULL")?
        .execute([session.get()])?;
    Ok(())
}

/// Turns that were running when an earlier engine ended.
pub fn cut_off(db: &Connection) -> Outcome<Vec<(SessionId, String, Before)>> {
    let mut query = db.prepare(
        "SELECT session_id, turn_id, before FROM turn_change WHERE before IS NOT NULL ORDER BY id",
    )?;
    let rows =
        query.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, String>(2)?)))?;
    let mut found = Vec::new();
    for row in rows {
        let (session, turn, before) = row?;
        found.push((SessionId::from_row(session), turn, serde_json::from_str(&before)?));
    }
    Ok(found)
}

/// Which of these conversations have a turn running or being handed over.
pub fn any_running(db: &Connection, sessions: &[SessionId]) -> Outcome<bool> {
    let mut query = db.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM session WHERE id = ?1 AND running_since IS NOT NULL)",
    )?;
    for session in sessions {
        if query.query_row([session.get()], |row| row.get(0))? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A finished turn by the item it began with, or by its own id. After a
/// conversation was rewound an item id can come again; the newest one counts.
pub fn find(db: &Connection, session: SessionId, turn: &str) -> Outcome<Option<Net>> {
    let mut query = db.prepare_cached(
        "SELECT id, at, shared, notice, files FROM turn_change
         WHERE session_id = ?1 AND (item_id = ?2 OR turn_id = ?2) AND before IS NULL
         ORDER BY id DESC LIMIT 1",
    )?;
    let found = query.query_row(params![session.get(), turn], |row| Ok(net(row))).optional()?;
    found.transpose()
}

/// Every finished turn of which it is known what it began with, oldest first.
pub fn all(db: &Connection, session: SessionId) -> Outcome<Vec<(String, Net)>> {
    let mut query = db.prepare_cached(
        "SELECT id, at, shared, notice, files, item_id FROM turn_change
         WHERE session_id = ?1 AND item_id IS NOT NULL AND before IS NULL ORDER BY id",
    )?;
    let rows = query.query_map([session.get()], |row| Ok((row.get(5)?, net(row))))?;
    rows.map(|row| {
        let (item, net) = row?;
        Ok((item, net?))
    })
    .collect()
}

fn net(row: &Row<'_>) -> Outcome<Net> {
    let version = [row.get(0)?, row.get(1)?];
    let (shared, notice): (bool, Option<String>) = (row.get(2)?, row.get(3)?);
    let files: Option<Vec<u8>> = row.get(4)?;
    let changes = files.map(|files| list(version[0], &files)).transpose()?;
    let changes = changes.map(|files| Changes { files, shared, notice: notice.clone() });
    Ok(Net { version, changes, notice })
}

fn list(row: i64, packed: &[u8]) -> Result<Vec<(ChangedFile, Details)>> {
    if packed.is_empty() {
        return Ok(Vec::new());
    }
    let list: Vec<Kept> = serde_json::from_slice(&unpack(packed)?)?;
    let restore = |Kept { file, at, note }| {
        let patches = at.map(|(start, length)| Patch::Kept(PatchAt { row, start, length }));
        (file, Details { patches: patches.into_iter().collect(), note })
    };
    Ok(list.into_iter().map(restore).collect())
}

/// The patches one below the other.
pub fn read(db: &Connection, wanted: &[Patch]) -> Outcome<String> {
    let mut all = String::new();
    for patch in wanted {
        match patch {
            Patch::Text(text) => all.push_str(text),
            Patch::Kept(PatchAt { row, start, length }) => {
                let packed: Vec<u8> = db
                    .prepare_cached(
                        "SELECT substr(patches, ?2, ?3) FROM turn_change WHERE id = ?1",
                    )?
                    .query_row(params![row, *start as i64 + 1, *length as i64], |row| row.get(0))?;
                all.push_str(&String::from_utf8_lossy(&unpack(&packed)?));
            }
        }
        if !all.is_empty() && !all.ends_with('\n') {
            all.push('\n');
        }
    }
    Ok(all)
}

fn pack(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(bytes)?;
    Ok(encoder.finish()?)
}

fn unpack(bytes: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let read = DeflateDecoder::new(bytes).take(LARGEST_PART).read_to_end(&mut out);
    read.map_err(|error| {
        Error::internal("The saved changes of this turn are damaged.").source_error(error)
    })?;
    Ok(out)
}
