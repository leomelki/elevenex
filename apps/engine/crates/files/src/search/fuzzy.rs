use super::index::Letters;

/// What a person typed to find a file: words that must all match, in any order.
pub struct Wanted(Vec<Word>);

struct Word {
    /// Lowercase.
    text: String,
    letters: Letters,
    /// Up to the last `/`, when the word names a folder too.
    folder: String,
}

/// How well something matches. Only the order means anything.
pub type Score = i32;

const WHOLE: Score = 1000;
const STEM: Score = 900;
const START: Score = 800;
const WORD_START: Score = 700;
const INSIDE: Score = 500;
const SCATTERED: Score = 200;
const ACROSS_FOLDERS: Score = 50;

/// What a query needs to know about a folder, worked out once for all its files.
pub struct FolderMatch {
    letters: Letters,
    words: Vec<InFolder>,
}

struct InFolder {
    /// How much of the word can be found in the folder's path, in order.
    taken: usize,
    /// How well the part that names a folder matches. `None` rules it out.
    named: Option<Score>,
}

impl Wanted {
    pub fn new(query: &str) -> Self {
        let query = query.replace('\\', "/").to_lowercase();
        let words = query.split_whitespace().take(8).map(|word| {
            let (folder, text) = word.rsplit_once('/').unwrap_or(("", word));
            let whole = if folder.is_empty() { text } else { word };
            let letters = Letters::of(&whole.replace('/', ""));
            Word { text: text.to_owned(), letters, folder: folder.trim_matches('/').to_owned() }
        });
        Self(words.collect())
    }

    pub fn folder(&self, path: &str) -> FolderMatch {
        let folded;
        let letters = Letters::of(path);
        let text = if letters.is_ascii() {
            path
        } else {
            folded = path.to_lowercase();
            &folded
        };
        let words = self.0.iter().map(|word| InFolder {
            taken: common(text.as_bytes(), word.text.as_bytes()),
            named: named(text, &word.folder),
        });
        FolderMatch { letters, words: words.collect() }
    }

    /// `None` if the file does not match.
    pub fn score(&self, folder: &FolderMatch, name: &str, letters: Letters) -> Option<Score> {
        let folded;
        let name = if letters.is_ascii() {
            name
        } else {
            folded = name.to_lowercase();
            &folded
        };
        let mut total = 0;
        for (word, inside) in self.0.iter().zip(&folder.words) {
            if !letters.and(folder.letters).has(word.letters) {
                return None;
            }
            let named = inside.named?;
            let found = in_name(name.as_bytes(), word.text.as_bytes());
            total += named + found.or_else(|| across(name, &word.text, inside.taken))?;
        }
        Some(total)
    }
}

fn eq(a: &[u8], b: &[u8]) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// How many bytes of `word` appear in `text` in order. Taking each at the first
/// chance leaves the least for what follows.
fn common(text: &[u8], word: &[u8]) -> usize {
    let mut taken = 0;
    for byte in text {
        if word.get(taken).is_some_and(|wanted| byte.eq_ignore_ascii_case(wanted)) {
            taken += 1;
        }
    }
    taken
}

/// The folder part of a word: best as whole names, else scattered.
fn named(path: &str, folder: &str) -> Option<Score> {
    if folder.is_empty() {
        return Some(0);
    }
    let (path, folder) = (path.as_bytes(), folder.as_bytes());
    let place = path.windows(folder.len().max(1)).rposition(|window| eq(window, folder));
    match place {
        Some(at) => {
            let starts = at == 0 || path[at - 1] == b'/';
            let ends = at + folder.len();
            let whole = ends == path.len() || path[ends] == b'/';
            Some(if starts && whole {
                300
            } else if starts {
                200
            } else {
                100
            })
        }
        None => (common(path, folder) == folder.len()).then_some(0),
    }
}

fn in_name(name: &[u8], word: &[u8]) -> Option<Score> {
    if word.is_empty() {
        return Some(0);
    }
    if word.len() > name.len() {
        return None;
    }
    if eq(&name[..word.len()], word) {
        return Some(match name.get(word.len()) {
            None => WHOLE,
            Some(b'.') => STEM,
            Some(_) => START,
        });
    }
    let mut inside = None;
    let first = word[0];
    for at in 1..=name.len() - word.len() {
        if name[at].eq_ignore_ascii_case(&first) && eq(&name[at..at + word.len()], word) {
            if starts_word(name, at) {
                return Some(WORD_START - at.min(50) as Score);
            }
            inside.get_or_insert(INSIDE - at.min(50) as Score);
        }
    }
    inside.or_else(|| scattered(name, word))
}

/// Letters in order but apart, as in `fmr` for `file_manager.rs`. Letters that
/// start a word or follow each other count for more.
fn scattered(name: &[u8], word: &[u8]) -> Option<Score> {
    let (mut score, mut taken, mut last) = (SCATTERED, 0, usize::MAX);
    for (at, byte) in name.iter().enumerate() {
        if !byte.eq_ignore_ascii_case(&word[taken]) {
            continue;
        }
        let follows = last != usize::MAX && last + 1 == at;
        score += if starts_word(name, at) {
            25
        } else if follows {
            15
        } else {
            -5
        };
        last = at;
        taken += 1;
        if taken == word.len() {
            return Some(score.clamp(ACROSS_FOLDERS + 50, INSIDE - 60));
        }
    }
    None
}

/// The word begins in the folder's path and ends in the name, or ends before.
fn across(name: &str, word: &str, taken: usize) -> Option<Score> {
    let rest = &word.as_bytes()[taken..];
    let found = common(name.as_bytes(), rest) == rest.len();
    found.then(|| ACROSS_FOLDERS + (rest.len() * 40 / word.len().max(1)) as Score)
}

fn starts_word(name: &[u8], at: usize) -> bool {
    let Some(before) = at.checked_sub(1).map(|before| name[before]) else { return true };
    !before.is_ascii_alphanumeric()
        || before.is_ascii_lowercase() && name[at].is_ascii_uppercase()
        || before.is_ascii_digit() != name[at].is_ascii_digit()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn best<'a>(query: &str, paths: &[&'a str]) -> Vec<&'a str> {
        let wanted = Wanted::new(query);
        let mut found: Vec<_> = paths
            .iter()
            .filter_map(|path| {
                let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
                let score = wanted.score(&wanted.folder(folder), name, Letters::of(name))?;
                Some((-score, path.len(), *path))
            })
            .collect();
        found.sort();
        found.into_iter().map(|(.., path)| path).collect()
    }

    #[test]
    fn puts_what_was_probably_meant_first() {
        let paths = [
            "src/index.ts",
            "src/components/index-list.ts",
            "src/reindex.ts",
            "docs/indexing/a.md",
            "src/in_dex.ts",
            "src/user/UserProfile.tsx",
            "src/user/up.ts",
            "Makefile",
        ];
        assert_eq!(
            best("index", &paths),
            [
                "src/index.ts",
                "src/components/index-list.ts",
                "src/reindex.ts",
                "src/in_dex.ts",
                "docs/indexing/a.md"
            ]
        );
        assert_eq!(best("up", &paths)[0], "src/user/up.ts");
        assert_eq!(best("uprof", &paths), ["src/user/UserProfile.tsx"]);
        assert_eq!(best("MAKE", &paths), ["Makefile"]);
        assert_eq!(best("compindex", &paths), ["src/components/index-list.ts"]);
        assert_eq!(best("user/up", &paths), ["src/user/up.ts", "src/user/UserProfile.tsx"]);
        assert_eq!(best("list comp", &paths), ["src/components/index-list.ts"]);
        assert!(best("indexz", &paths).is_empty());
        assert_eq!(best("", &paths).len(), paths.len());
    }

    #[test]
    fn ignores_case_beyond_ascii() {
        assert_eq!(best("éTÉ", &["Été.md", "ete.md"]), ["Été.md"]);
        assert_eq!(best("документ", &["Документы/a", "x"]), ["Документы/a"]);
    }
}
