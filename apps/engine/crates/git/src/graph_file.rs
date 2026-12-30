//! Writing the file in which Git looks up parents and dates of commits.
//!
//! The format is described in `gitformat-commit-graph(5)`. `git commit-graph write` cannot do this
//! for a shallow repository: it wants the commits beyond the boundary, which are usually not there.

use crate::Oid;
use base::{Error, Result, digest_hex};

/// Commits as they are read from Git, parents before their children.
#[derive(Default)]
pub(crate) struct Commits {
    /// Length of an id.
    length: usize,
    ids: Vec<u8>,
    trees: Vec<u8>,
    /// Parents of all commits, one after the other.
    parents: Vec<u8>,
    rows: Vec<Row>,
}

struct Row {
    date: u64,
    parents: usize,
}

/// `<commit> <tree> <date> <parents>`. The date is that of the committer.
pub(crate) const FORMAT: &str = "--format=tformat:%H %T %ct %P";

const NO_PARENT: u32 = 0x7000_0000;
/// More than two parents: the rest is in a list of its own. Also ends such a list.
const MARK: u32 = 0x8000_0000;
const MOST_COMMITS: usize = NO_PARENT as usize;
const HIGHEST: u32 = 0x3fff_ffff;

fn odd() -> Error {
    Error::internal("Git described a commit in an unexpected way.")
}

impl Commits {
    /// One record of `git log -z` with [`FORMAT`].
    pub fn add(&mut self, record: &[u8]) -> Result<()> {
        let mut fields = record.split(|byte| *byte == b' ').filter(|field| !field.is_empty());
        let mut id = || fields.next().and_then(Oid::from_hex);
        let (commit, tree) = id().zip(id()).ok_or_else(odd)?;
        // Some very old tools wrote impossible dates. Git takes these as 0 as well.
        let date = fields.next().ok_or_else(odd)?;
        let date = std::str::from_utf8(date).ok().and_then(|date| date.parse().ok());
        let date: u64 = date.unwrap_or(0);
        self.length = commit.bytes().len();
        self.ids.extend_from_slice(commit.bytes());
        self.trees.extend_from_slice(tree.bytes());
        for parent in fields {
            self.parents.extend_from_slice(Oid::from_hex(parent).ok_or_else(odd)?.bytes());
        }
        self.rows.push(Row { date, parents: self.parents.len() });
        if self.rows.len() < MOST_COMMITS { Ok(()) } else { Err(odd()) }
    }

    /// The file, and the name it needs. Takes a while for a million commits.
    pub fn encode(&self) -> Result<(String, Vec<u8>)> {
        if self.rows.is_empty() {
            return Err(odd());
        }
        let (count, length) = (self.rows.len(), self.length);
        let id = |at: u32| &self.ids[at as usize * length..][..length];
        let mut order: Vec<u32> = (0..u32::try_from(count).map_err(|_| odd())?).collect();
        order.sort_unstable_by_key(|at| id(*at));
        // How many ids begin with a byte up to this one.
        let mut fan = [0_u32; 256];
        order.iter().for_each(|at| fan[usize::from(id(*at)[0])] += 1);
        (1..256).for_each(|byte| fan[byte] += fan[byte - 1]);
        let place = |parent: &[u8]| -> Result<u32> {
            let first = usize::from(parent[0]);
            let from = if first == 0 { 0 } else { fan[first - 1] as usize };
            let within = &order[from..fan[first] as usize];
            let at = within.binary_search_by_key(&parent, |at| id(*at)).map_err(|_| odd())?;
            u32::try_from(from + at).map_err(|_| odd())
        };

        let mut places = vec![0_u32; count];
        for (place, at) in (0..).zip(&order) {
            places[*at as usize] = place;
        }
        // Both by place. A commit has to be above its parents in each.
        let (mut levels, mut dates) = (vec![0_u32; count], vec![0_u64; count]);
        let mut edges: Vec<u8> = Vec::new();
        let mut known = vec![[NO_PARENT; 2]; count];
        let mut from = 0;
        for (row, own) in self.rows.iter().zip(&places) {
            let own = *own as usize;
            let parents = self.parents[from..row.parents].chunks_exact(length);
            let parents: Vec<u32> = parents.map(place).collect::<Result<_>>()?;
            from = row.parents;
            let (mut level, mut date) = (0, row.date.saturating_sub(1));
            for parent in &parents {
                let parent = *parent as usize;
                if levels[parent] == 0 {
                    // Not before its child.
                    return Err(odd());
                }
                level = level.max(levels[parent]);
                date = date.max(dates[parent]);
            }
            levels[own] = (level + 1).min(HIGHEST);
            dates[own] = date + 1;
            known[own] = match parents[..] {
                [] => [NO_PARENT; 2],
                [one] => [one, NO_PARENT],
                [one, two] => [one, two],
                [one, ref rest @ ..] => {
                    let list = u32::try_from(edges.len() / 4).map_err(|_| odd())? | MARK;
                    for (n, parent) in rest.iter().enumerate() {
                        let last = if n + 1 == rest.len() { MARK } else { 0 };
                        edges.extend_from_slice(&(parent | last).to_be_bytes());
                    }
                    [one, list]
                }
            };
        }

        let date_of = |at: &u32| self.rows[*at as usize].date & 0x3_ffff_ffff;
        let mut data = Vec::with_capacity(count * (length + 16));
        let mut later = Vec::with_capacity(count * 4);
        for (place, at) in order.iter().enumerate() {
            data.extend_from_slice(&self.trees[*at as usize * length..][..length]);
            data.extend(known[place].iter().flat_map(|parent| parent.to_be_bytes()));
            let level = u64::from(levels[place]) << 34;
            data.extend_from_slice(&(level | date_of(at)).to_be_bytes());
            let offset = dates[place].wrapping_sub(self.rows[*at as usize].date);
            if let Some(offset) = u32::try_from(offset).ok().filter(|offset| *offset < MARK) {
                later.extend_from_slice(&offset.to_be_bytes());
            }
        }
        // Without these Git goes by the levels, which is nearly as fast. Impossible dates only.
        if later.len() != count * 4 || self.rows.iter().any(|row| row.date > 0x3_ffff_ffff) {
            later.clear();
        }
        let fan: Vec<u8> = fan.iter().flat_map(|count| count.to_be_bytes()).collect();
        let mut names = Vec::with_capacity(count * length);
        order.iter().for_each(|at| names.extend_from_slice(id(*at)));

        let chunks =
            [(b"OIDF", fan), (b"OIDL", names), (b"CDAT", data), (b"GDA2", later), (b"EDGE", edges)];
        let chunks: Vec<_> = chunks.iter().filter(|(_, chunk)| !chunk.is_empty()).collect();
        let hash = if length == 32 { 2 } else { 1 };
        let mut file = b"CGPH".to_vec();
        file.extend_from_slice(&[1, hash, u8::try_from(chunks.len()).map_err(|_| odd())?, 0]);
        let mut at = (8 + 12 * (chunks.len() + 1)) as u64;
        for (name, chunk) in &chunks {
            file.extend_from_slice(*name);
            file.extend_from_slice(&at.to_be_bytes());
            at += chunk.len() as u64;
        }
        file.extend_from_slice(&[0; 4]);
        file.extend_from_slice(&at.to_be_bytes());
        chunks.iter().for_each(|(_, chunk)| file.extend_from_slice(chunk));
        // A checksum in Git's own files. Only `git commit-graph verify` computes it. For the rest it
        // is a name, which has to be the same at the end and outside.
        let mut name = digest_hex([&file[..]]);
        name.truncate(length * 2);
        file.extend_from_slice(Oid::from_hex(name.as_bytes()).ok_or_else(odd)?.bytes());
        Ok((name, file))
    }
}
