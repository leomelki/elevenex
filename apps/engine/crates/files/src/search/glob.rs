use base::{Error, Result};

/// Which paths a search covers, in the notation of `.gitignore` plus `{a,b}`.
#[derive(Default)]
pub struct Filter {
    include: Vec<Glob>,
    exclude: Vec<Glob>,
}

/// One name of a pattern each. `None` stands for `**`.
struct Glob(Vec<Option<Vec<char>>>);

const MOST_PATTERNS: usize = 64;

impl Filter {
    pub fn new(include: &[String], exclude: &[String]) -> Result<Self> {
        Ok(Self { include: parse(include)?, exclude: parse(exclude)? })
    }
    /// An excluded folder excludes everything in it.
    pub fn allows(&self, folder: &str, name: &str) -> bool {
        if self.include.is_empty() && self.exclude.is_empty() {
            return true;
        }
        let path = crate::path::join(folder, name);
        let names: Vec<&str> = path.split('/').collect();
        (self.include.is_empty() || self.include.iter().any(|glob| glob.matches(&names, false)))
            && !self.exclude.iter().any(|glob| glob.matches(&names, true))
    }
}

fn parse(patterns: &[String]) -> Result<Vec<Glob>> {
    let refused = || Error::invalid("There are too many file patterns.").code("invalid-pattern");
    let mut globs = Vec::new();
    for pattern in patterns.iter().filter(|pattern| !pattern.is_empty()) {
        if pattern.len() > 512 {
            return Err(refused());
        }
        for pattern in alternatives(pattern) {
            globs.push(Glob::new(&pattern));
            if globs.len() > MOST_PATTERNS {
                return Err(refused());
            }
        }
    }
    Ok(globs)
}

/// `a{b,c}d` means `abd` and `acd`. Stops early at a hopeless number of them.
fn alternatives(pattern: &str) -> Vec<String> {
    let mut open = vec![pattern.to_owned()];
    let mut done = Vec::new();
    while let Some(pattern) = open.pop() {
        let braces =
            pattern.rfind('{').and_then(|start| Some((start, start + pattern[start..].find('}')?)));
        match braces {
            Some((start, end)) if open.len() + done.len() <= MOST_PATTERNS => {
                let (before, after) = (&pattern[..start], &pattern[end + 1..]);
                let choices = pattern[start + 1..end].split(',');
                open.extend(choices.map(|choice| format!("{before}{choice}{after}")));
            }
            _ => done.push(pattern),
        }
    }
    done
}

impl Glob {
    fn new(pattern: &str) -> Self {
        let text = pattern.trim_end_matches('/');
        let mut names: Vec<_> = text
            .trim_start_matches('/')
            .split('/')
            .map(|name| (name != "**").then(|| name.chars().collect()))
            .collect();
        // Without a slash it means a name at any depth.
        if !text.contains('/') {
            names.insert(0, None);
        }
        // At the end `**` means what is inside, so there has to be something.
        if matches!(names.last(), Some(None)) {
            names.insert(names.len() - 1, Some(vec!['*']));
        }
        Self(names)
    }

    /// Follows every way to match at once, so no pattern can make it slow.
    fn matches(&self, names: &[&str], or_anything_in_it: bool) -> bool {
        let count = self.0.len();
        // Which beginnings of the pattern match the names so far.
        let mut reached = vec![false; count + 1];
        reached[0] = true;
        let skip = |reached: &mut [bool]| {
            for at in 0..count {
                // `**` may stand for nothing.
                reached[at + 1] |= reached[at] && self.0[at].is_none();
            }
        };
        skip(&mut reached);
        for name in names {
            let mut next = vec![false; count + 1];
            for at in (0..count).filter(|at| reached[*at]) {
                match &self.0[at] {
                    None => next[at] = true,
                    Some(pattern) => next[at + 1] |= is_match(pattern, name),
                }
            }
            skip(&mut next);
            reached = next;
            if or_anything_in_it && reached[count] {
                return true;
            }
        }
        reached[count]
    }
}

/// `*`, `?` and `[a-z]`, `[!a-z]` within one name.
fn is_match(pattern: &[char], name: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let (mut at, mut from) = (0, 0);
    // Where the last `*` was, and how much of the name it has taken.
    let mut star: Option<(usize, usize)> = None;
    while from < name.len() {
        let step = match pattern.get(at) {
            Some('*') => {
                star = Some((at + 1, from));
                at += 1;
                continue;
            }
            Some('?') => Some(at + 1),
            Some('[') => class(&pattern[at + 1..], name[from]).map_or_else(
                // Not closed, so an ordinary character.
                || (name[from] == '[').then_some(at + 1),
                |(matched, length)| matched.then_some(at + 1 + length),
            ),
            Some(letter) => (*letter == name[from]).then_some(at + 1),
            None => None,
        };
        match (step, star) {
            (Some(next), _) => (at, from) = (next, from + 1),
            (None, Some((after, taken))) => {
                star = Some((after, taken + 1));
                (at, from) = (after, taken + 1);
            }
            (None, None) => return false,
        }
    }
    pattern[at..].iter().all(|rest| *rest == '*')
}

/// Whether the class matches, and its length up to and including the `]`.
fn class(pattern: &[char], letter: char) -> Option<(bool, usize)> {
    let negated = matches!(pattern.first(), Some('!' | '^'));
    let start = usize::from(negated);
    // A `]` right at the start is a member.
    let end = start + 1 + pattern.get(start + 1..)?.iter().position(|c| *c == ']')?;
    let (mut members, mut found) = (&pattern[start..end], false);
    while let Some((first, rest)) = members.split_first() {
        members = match rest {
            ['-', last, rest @ ..] => {
                found |= (*first..=*last).contains(&letter);
                rest
            }
            rest => {
                found |= *first == letter;
                rest
            }
        };
    }
    Some((found != negated, end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allows(include: &[&str], exclude: &[&str], path: &str) -> bool {
        let own = |list: &[&str]| list.iter().map(|text| (*text).to_owned()).collect::<Vec<_>>();
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        Filter::new(&own(include), &own(exclude)).unwrap().allows(folder, name)
    }

    #[test]
    fn follows_the_rules_editors_and_git_use() {
        for (pattern, yes, no) in [
            ("*.ts", "a/b.ts", "a/b.tsx"),
            ("**/*.ts", "b.ts", "ts"),
            ("src/**", "src/a/b", "lib/src/a"),
            ("/src/*.rs", "src/a.rs", "src/a/b.rs"),
            ("**/test/**", "a/test/b/c", "a/tests/b"),
            ("*.{ts,js}", "x.js", "x.rs"),
            ("{a,b}/{c,d}.x", "b/c.x", "c/c.x"),
            ("file-[0-9]?.txt", "file-1a.txt", "file-aa.txt"),
            ("[!a]*", "b", "a"),
            ("a*b*c", "aXbXbc", "aXbX"),
            ("[x", "[x", "x"),
            ("é*", "été", "ete"),
        ] {
            assert!(allows(&[pattern], &[], yes), "{pattern} should match {yes}");
            assert!(!allows(&[pattern], &[], no), "{pattern} should not match {no}");
        }
    }

    #[test]
    fn an_excluded_folder_takes_its_contents_along() {
        for path in ["node_modules/a/b.js", "packages/x/node_modules/y"] {
            assert!(!allows(&[], &["**/node_modules"], path));
            assert!(!allows(&["**/*.js"], &["node_modules/"], path));
        }
        assert!(allows(&[], &["**/node_modules"], "src/node_modules.ts"));
        assert!(allows(&[], &[], "anything"));
    }

    #[test]
    fn hostile_patterns_stay_cheap() {
        let braces = vec!["{a,b}".repeat(40)];
        assert!(Filter::new(&braces, &[]).is_err());
        let stars = "*a".repeat(100) + "b";
        assert!(!allows(&[&stars], &[], &"a".repeat(250)));
        let folders = "**/a/".repeat(60) + "b";
        assert!(!allows(&[&folders], &[], &vec!["a"; 120].join("/")));
    }
}
