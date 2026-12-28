//! Cutting text to what the contract allows. Lengths are UTF-16 units, because
//! that is how the desktop counts.

use crate::wire::TextSource;
use base::{clip_utf16, utf16_len};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// At most `units` of `text`.
pub fn cut(text: &str, units: usize) -> String {
    clip_utf16(text, units).text.to_owned()
}

/// One line of at most `units` for a label. `None` if there is nothing to read.
pub fn line(text: &str, units: usize) -> Option<String> {
    let start = clip_utf16(text.trim_start(), units * 2).text;
    let mut out = String::with_capacity(start.len().min(units));
    for word in start.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    let kept = clip_utf16(&out, units).text.trim_end().len();
    out.truncate(kept);
    (!out.is_empty()).then_some(out)
}

/// The part of a message to send with its row, and where to find the rest.
pub fn preview(text: &str, units: usize) -> (&str, Option<TextSource>) {
    let shown = clip_utf16(text, units);
    let source = shown.cut.then(|| TextSource { revision: revision(text), total: utf16_len(text) });
    (shown.text, source)
}

/// Tool output for the evidence view, and whether some was left out.
pub fn clip_result(text: &str, units: usize) -> (&str, bool) {
    let shown = clip_utf16(text, units);
    (shown.text, shown.cut)
}

/// SHA-256 over UTF-16LE, which the desktop computes for the text it assembled.
pub fn revision(text: &str) -> String {
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 4096];
    let mut used = 0;
    for unit in text.encode_utf16() {
        buffer[used..used + 2].copy_from_slice(&unit.to_le_bytes());
        used += 2;
        if used == buffer.len() {
            hash.update(buffer);
            used = 0;
        }
    }
    hash.update(&buffer[..used]);
    hash.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `text` from this UTF-16 offset on. `None` if it is past the end or inside a
/// character.
pub fn from_offset(text: &str, offset: usize) -> Option<&str> {
    let before = clip_utf16(text, offset).text;
    (utf16_len(before) == offset).then(|| &text[before.len()..])
}

/// JSON of at most `units` that still parses: long strings lose their end first,
/// because the names and paths around them are what a reader looks for.
pub fn short_json(text: &str, units: usize) -> (String, bool) {
    if utf16_len(text) <= units {
        return (text.to_owned(), false);
    }
    if let Ok(value) = serde_json::from_str::<Value>(text) {
        let mut longest = units / 2;
        while longest >= 32 {
            let mut value = value.clone();
            shorten(&mut value, longest);
            let short = value.to_string();
            if utf16_len(&short) <= units {
                return (short, true);
            }
            longest /= 2;
        }
    }
    (cut(text, units), true)
}

fn shorten(value: &mut Value, longest: usize) {
    match value {
        Value::String(text) => {
            let kept = clip_utf16(text, longest);
            if kept.cut {
                *text = format!("{}…", kept.text);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|value| shorten(value, longest)),
        Value::Object(fields) => fields.values_mut().for_each(|value| shorten(value, longest)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_one_line_within_their_limit() {
        assert_eq!(line("  a\n\tb   c ", 20).unwrap(), "a b c");
        assert_eq!(line("abc def", 4).unwrap(), "abc");
        assert_eq!(line(" \n ", 4), None);
        assert_eq!(line("😀😀", 3).unwrap(), "😀");
    }

    #[test]
    fn offsets_count_like_javascript() {
        assert_eq!(from_offset("a😀b", 3), Some("b"));
        assert_eq!(from_offset("a😀b", 2), None);
        assert_eq!(from_offset("ab", 2), Some(""));
        assert_eq!(from_offset("ab", 3), None);
    }

    #[test]
    fn revisions_match_the_desktop() {
        // crypto.subtle.digest('SHA-256', utf16le('a😀'))
        let expected = Sha256::digest([0x61, 0, 0x3d, 0xd8, 0, 0xde]);
        let expected: String = expected.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(revision("a😀"), expected);
        assert_eq!(revision(&"x".repeat(5000)).len(), 64);
    }

    #[test]
    fn shortened_json_still_parses() {
        let text =
            serde_json::json!({"path": "src/a.rs", "content": "y".repeat(90_000)}).to_string();
        let (short, cut) = short_json(&text, 16_000);
        assert!(cut && utf16_len(&short) <= 16_000);
        let value: Value = serde_json::from_str(&short).unwrap();
        assert_eq!(value["path"], "src/a.rs");
        assert!(value["content"].as_str().unwrap().len() > 3_000);
        let many = serde_json::json!(vec!["abc"; 9_000]).to_string();
        assert_eq!(utf16_len(&short_json(&many, 16_000).0), 16_000);
    }
}
