//! Opening a conversation the desktop has seen before.
//!
//! The desktop describes the rows it kept as up to 48 blocks: how many rows, a
//! short hash of the first one's id to find it by, and a SHA-256 of the block's
//! JSON. Blocks that are still right are named instead of sent. Its last row may
//! be text that has grown since; then only the new part is sent.

use crate::{
    row::Row,
    window::OPENING,
    wire::{ROW_TEXT, TextSource},
};
use base::{Error, Result, clip_utf16, utf16_len};
use rustc_hash::FxHashMap;
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

const BLOCKS: usize = 48;

/// What a reader says it has.
#[derive(Clone, Debug)]
pub struct Known(Vec<Block>);
#[derive(Clone, Debug)]
struct Block {
    from: usize,
    count: usize,
    anchor: String,
    digest: String,
    /// Set for a last row whose text may have grown.
    tip: Option<Tip>,
}
#[derive(Clone, Debug)]
struct Tip {
    length: usize,
    source: Option<TextSource>,
}

/// `at` in the opening stand `count` rows that the reader has from `from` on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reuse {
    pub at: usize,
    pub from: usize,
    pub count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub append: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text_source: Option<TextSource>,
}

impl Known {
    /// `1_<count>.<anchor>.<digest>[.<length>[.<total>.<revision>]]_…`
    pub fn parse(text: &str) -> Result<Self> {
        Self::read(text).ok_or_else(|| Error::invalid("Invalid conversation cache validator."))
    }
    fn read(text: &str) -> Option<Self> {
        let parts: Vec<&str> = text.strip_prefix("1_")?.split('_').collect();
        if text.len() > 4096 || parts.len() > BLOCKS {
            return None;
        }
        let number = |digits: &str, longest: usize| {
            let plain = digits.bytes().all(|b| b.is_ascii_digit());
            let one_spelling = digits == "0" || !digits.starts_with('0');
            let fits = (1..=longest).contains(&digits.len());
            (plain && one_spelling && fits).then(|| digits.parse::<usize>().ok()).flatten()
        };
        let hex = |digits: &str| digits.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        let sha = |digits: &str| digits.len() == 64 && hex(digits);
        let mut blocks: Vec<Block> = Vec::with_capacity(parts.len());
        let mut from = 0;
        for (index, part) in parts.iter().enumerate() {
            let fields: Vec<&str> = part.split('.').collect();
            let (&[count, anchor, digest], tip) = fields.split_first_chunk::<3>()?;
            let count = number(count, 4).filter(|count| *count > 0)?;
            let tip = match tip {
                [] => None,
                [length] => Some(Tip { length: number(length, 5)?, source: None }),
                [length, total, revision] => {
                    let total = number(total, 16)?;
                    let source = TextSource { revision: (*revision).to_owned(), total };
                    Some(Tip { length: number(length, 5)?, source: Some(source) })
                }
                _ => return None,
            };
            let last = index + 1 == parts.len();
            let tip_fits = tip.as_ref().is_none_or(|tip| {
                let source = tip.source.as_ref();
                count == 1
                    && last
                    && tip.length <= ROW_TEXT
                    && source.is_none_or(|s| s.total > tip.length && sha(&s.revision))
            });
            let fits = (1..=8).contains(&anchor.len()) && hex(anchor) && sha(digest);
            if !fits || !tip_fits || from + count > OPENING.rows {
                return None;
            }
            let (anchor, digest) = (anchor.to_owned(), digest.to_owned());
            blocks.push(Block { from, count, anchor, digest, tip });
            from += count;
        }
        Some(Self(blocks))
    }

    /// Split an opening into rows to send and rows the reader has.
    pub fn compare(&self, rows: &[Arc<Row>]) -> (Vec<Arc<Row>>, Vec<Reuse>) {
        let mut places: FxHashMap<String, Option<usize>> = FxHashMap::default();
        for (index, row) in rows.iter().enumerate() {
            // An anchor that two rows share finds neither.
            places.entry(anchor(&row.id)).and_modify(|at| *at = None).or_insert(Some(index));
        }
        let mut used = vec![false; rows.len()];
        let mut found: Vec<Reuse> = Vec::new();
        for block in &self.0 {
            let Some(at) = places.get(&block.anchor).copied().flatten() else { continue };
            let Some(here) = rows.get(at..at + block.count) else { continue };
            // Never hash a row twice, whatever the request says.
            if used[at..at + block.count].contains(&true) {
                continue;
            }
            used[at..at + block.count].fill(true);
            found.extend(block.matches(at, here));
        }
        found.sort_by_key(|reuse| reuse.at);
        let mut reuse: Vec<Reuse> = Vec::with_capacity(found.len());
        let (mut changed, mut through) = (Vec::new(), 0);
        for next in found {
            changed.extend_from_slice(&rows[through..next.at]);
            let gap = next.at != through;
            through = next.at + next.count;
            match reuse.last_mut() {
                Some(last)
                    if !gap
                        && last.is_plain()
                        && next.is_plain()
                        && last.from + last.count == next.from =>
                {
                    last.count += next.count;
                }
                _ => reuse.push(next),
            }
        }
        changed.extend_from_slice(&rows[through..]);
        (changed, reuse)
    }
}

impl Reuse {
    fn is_plain(&self) -> bool {
        self.append.is_none() && self.text_source.is_none()
    }
}

impl Block {
    fn matches(&self, at: usize, rows: &[Arc<Row>]) -> Option<Reuse> {
        let reuse =
            Reuse { at, from: self.from, count: self.count, append: None, text_source: None };
        let (Some(tip), [row]) = (&self.tip, rows) else {
            return self.is(rows.iter().map(|row| row.json.get())).then_some(reuse);
        };
        if !row.grows {
            return self.is([row.json.get()]).then_some(reuse);
        }
        let mut record: Map<String, Value> = serde_json::from_str(row.json.get()).ok()?;
        let text = record.get("text")?.as_str()?.to_owned();
        let shared = clip_utf16(&text, tip.length).text;
        if utf16_len(shared) != tip.length {
            return None;
        }
        let source: Option<TextSource> = record.get("textSource").map(|source| TextSource {
            revision: source["revision"].as_str().unwrap_or_default().to_owned(),
            total: source["total"].as_u64().and_then(|n| usize::try_from(n).ok()).unwrap_or(0),
        });
        let news = source.filter(|source| tip.source.as_ref() != Some(source));
        // The row as the reader has it, if nothing but its text went on.
        record.insert("text".into(), shared.into());
        if news.is_some() {
            record.insert("truncated".into(), tip.source.is_some().into());
            match &tip.source {
                Some(source) => record.insert("textSource".into(), serde_json::json!(source)),
                None => record.remove("textSource"),
            };
        }
        let before = serde_json::to_string(&record).ok()?;
        let append = Some(&text[shared.len()..]).filter(|text| !text.is_empty());
        self.is([&*before]).then(|| Reuse {
            append: append.map(str::to_owned),
            text_source: news,
            ..reuse
        })
    }

    fn is<'a>(&self, rows: impl IntoIterator<Item = &'a str>) -> bool {
        let mut hash = Sha256::new();
        for (index, row) in rows.into_iter().enumerate() {
            hash.update(if index == 0 { "[" } else { "," });
            hash.update(row);
        }
        hash.update("]");
        let hash = hash.finalize();
        hash.iter().map(|byte| format!("{byte:02x}")).collect::<String>() == self.digest
    }
}

/// FNV-1a over the id's UTF-16 units, as the desktop computes it.
fn anchor(id: &str) -> String {
    let hash = id
        .encode_utf16()
        .fold(2_166_136_261_u32, |hash, unit| (hash ^ u32::from(unit)).wrapping_mul(16_777_619));
    format!("{hash:x}")
}
