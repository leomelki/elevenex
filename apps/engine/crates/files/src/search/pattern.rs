use base::{Error, Result};
use memchr::{memchr2, memmem};
use std::ops::Range;

/// The text a search looks for.
///
/// Compares whole letters, so an accent matters but letter case need not. It
/// jumps from one occurrence of the rarest letter to the next, which is what
/// makes looking through gigabytes quick.
pub struct Pattern {
    /// Both cases of every byte. Equal ones where case matters or has none.
    bytes: Vec<[u8; 2]>,
    /// The position whose letter is probably the rarest.
    anchor: usize,
    exact: Option<memmem::Finder<'static>>,
    folded: String,
    word: bool,
}

pub const LONGEST: usize = 1000;

impl Pattern {
    pub fn new(text: &str, regex: bool, case_sensitive: bool, word: bool) -> Result<Self> {
        let refused = |message: &'static str| Err(Error::invalid(message).code("invalid-pattern"));
        if text.is_empty() || text.len() > LONGEST || text.contains(['\n', '\r', '\0']) {
            return refused("Enter a single line of text to search for.");
        }
        if regex {
            return Err(Error::invalid("Searching with regular expressions is not available.")
                .code("regex-unavailable"));
        }
        let mut bytes = Vec::with_capacity(text.len());
        for letter in text.chars() {
            let (mut own, mut low, mut high) = ([0; 4], String::new(), String::new());
            let own = letter.encode_utf8(&mut own);
            if !case_sensitive {
                low.extend(letter.to_lowercase());
                high.extend(letter.to_uppercase());
            }
            // A few letters change length with their case. They only match themselves.
            let pair = if low.len() == own.len() && high.len() == own.len() {
                (low.as_bytes(), high.as_bytes())
            } else {
                (own.as_bytes(), own.as_bytes())
            };
            bytes.extend(pair.0.iter().zip(pair.1).map(|(low, high)| [*low, *high]));
        }
        let cased = bytes.iter().any(|[low, high]| low != high);
        let anchor = (0..bytes.len()).min_by_key(|at| commonness(bytes[*at][0])).unwrap_or(0);
        Ok(Self {
            anchor,
            exact: (!cased).then(|| memmem::Finder::new(text).into_owned()),
            folded: text.to_lowercase(),
            bytes,
            word,
        })
    }

    /// The first match at or after `from`.
    pub fn find(&self, text: &[u8], mut from: usize) -> Option<Range<usize>> {
        loop {
            let start = match &self.exact {
                Some(finder) => from + finder.find(text.get(from..)?)?,
                None => self.find_folded(text, from)?,
            };
            let found = start..start + self.bytes.len();
            if !self.word || is_word(text, &found) {
                return Some(found);
            }
            from = start + 1;
        }
    }

    fn find_folded(&self, text: &[u8], from: usize) -> Option<usize> {
        let [low, high] = self.bytes[self.anchor];
        let mut at = from + self.anchor;
        loop {
            at += memchr2(low, high, text.get(at..)?)?;
            let start = at - self.anchor;
            let window = text.get(start..start + self.bytes.len())?;
            if window.iter().zip(&self.bytes).all(|(byte, pair)| pair.contains(byte))
                && (window.is_ascii() || self.is_same_text(window))
            {
                return Some(start);
            }
            at += 1;
        }
    }

    /// Byte by byte, halves of two different letters could pass for one.
    fn is_same_text(&self, window: &[u8]) -> bool {
        std::str::from_utf8(window).is_ok_and(|text| text.to_lowercase() == self.folded)
    }
}

/// Roughly how often a byte occurs in source code.
fn commonness(byte: u8) -> usize {
    const FROM_COMMON: &[u8] = b" etaoinsrlcdpumfhg_.(,)-=\"/:;by'vwkx{}[]01TSCEIAPNRDOLMFBUq2jz";
    FROM_COMMON.iter().position(|c| *c == byte).map_or(0, |place| FROM_COMMON.len() - place)
}

fn is_word(text: &[u8], found: &Range<usize>) -> bool {
    let joins = |byte: Option<&u8>| {
        byte.is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte >= 0x80)
    };
    // Text that starts with a symbol has a boundary there already.
    let inside = |at: usize| joins(text.get(at));
    let before = found.start.checked_sub(1).is_some_and(inside) && inside(found.start);
    let after = inside(found.end) && found.end.checked_sub(1).is_some_and(inside);
    !before && !after
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(pattern: &str, case_sensitive: bool, word: bool, text: &str) -> Vec<usize> {
        let pattern = Pattern::new(pattern, false, case_sensitive, word).unwrap();
        let (mut starts, mut from) = (Vec::new(), 0);
        while let Some(found) = pattern.find(text.as_bytes(), from) {
            starts.push(found.start);
            from = found.end;
        }
        starts
    }

    #[test]
    fn finds_by_letter_case_and_whole_word() {
        let text = "Needle needle NEEDLES _needle é needle";
        assert_eq!(all("needle", true, false, text), [7, 23, 33]);
        assert_eq!(all("needle", false, false, text), [0, 7, 14, 23, 33]);
        assert_eq!(all("needle", false, true, text), [0, 7, 33]);
        assert_eq!(all("->x", true, true, "a->x ->xy ->x"), [1, 10]);
        assert_eq!(all("aa", true, false, "aaaa"), [0, 2]);
        assert!(all("needles!", false, false, text).is_empty());
    }

    #[test]
    fn folds_letters_beyond_ascii_without_mixing_them() {
        assert_eq!(all("École", false, false, "école ÉCOLE ecole"), [0, 7]);
        assert_eq!(all("привет", false, false, "ПРИВЕТ привет"), [0, 13]);
        assert_eq!(all("straße", false, false, "STRAßE Straße"), [0, 8]);
    }

    #[test]
    fn agrees_with_a_plain_search_on_random_text() {
        let mut seed = 7u32;
        let mut next = |among: &[u8]| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            among[(seed >> 16) as usize % among.len()]
        };
        for length in 1..6 {
            for _ in 0..200 {
                let text: Vec<u8> = (0..300).map(|_| next(b"aAbB_ ")).collect();
                let wanted: Vec<u8> = (0..length).map(|_| next(b"aAbB_ ")).collect();
                let wanted = String::from_utf8(wanted).unwrap();
                let pattern = Pattern::new(&wanted, false, false, false).unwrap();
                let plain = text
                    .windows(length)
                    .position(|window| window.eq_ignore_ascii_case(wanted.as_bytes()));
                assert_eq!(pattern.find(&text, 0).map(|found| found.start), plain);
            }
        }
    }
}
