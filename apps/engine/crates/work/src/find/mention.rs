//! What a message says about where its work is: a path, the address of a
//! repository, or the name of one that is known. Pure text; nothing is opened.

use std::{ops::Range, path::PathBuf};

/// Something in a text that may name a repository, by where it begins.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Mentions {
    pub paths: Vec<PathBuf>,
    pub addresses: Vec<(usize, Address)>,
    text: String,
    /// The text without the two above, so that a part of them is no name.
    rest: String,
}

/// A repository on a server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Address {
    /// For Git.
    pub url: String,
    /// The name its folder gets.
    pub name: String,
    /// The same for every way to write it: `github.com/owner/name`.
    pub id: String,
}

/// Where the first two parts of a web page's path are a repository. Elsewhere
/// only an address that ends with `.git` is known to be one.
const HOSTS: &[&str] = &["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];
/// Pages of these hosts that look like owners.
const PAGES: &[&str] = &[
    "about",
    "apps",
    "collections",
    "enterprise",
    "explore",
    "features",
    "login",
    "marketplace",
    "new",
    "orgs",
    "search",
    "settings",
    "sponsors",
    "topics",
    "users",
];

impl Mentions {
    pub fn of(text: &str, home: &std::path::Path) -> Self {
        let mut found = Self { text: text.to_owned(), rest: text.to_owned(), ..Self::default() };
        let mut covered: Vec<Range<usize>> = Vec::new();
        for (range, word) in words(text) {
            if covered.iter().any(|known| known.contains(&range.start)) {
                continue;
            }
            if let Some(path) = path(word, home) {
                found.paths.push(path);
            } else if let Some(address) = Address::parse(word) {
                found.addresses.push((range.start, address));
            } else if !word.contains("://") {
                continue;
            }
            covered.push(range);
        }
        for range in covered {
            found.rest.replace_range(range.clone(), &" ".repeat(range.len()));
        }
        found
    }

    /// The repository that the message names first, by where it does and by its
    /// place in the list of names and paths. At one place the longest name, and
    /// of one name the first of the list. `mentions.json` has examples, which the desktop app
    /// follows too, because it says where a message goes before it is sent.
    pub fn first<'a>(
        &self,
        known: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Option<(usize, usize)> {
        let (text, whole) = (self.rest.to_lowercase(), plain(&self.text));
        let named = known.enumerate().filter_map(|(index, (name, path))| {
            let places = [named(&text, &name.to_lowercase()), within(&whole, &plain(path))];
            Some((places.into_iter().flatten().min()?, std::cmp::Reverse(name.len()), index))
        });
        named.min().map(|(at, _, index)| (at, index))
    }
}

/// A path in the one way that makes two comparable.
fn plain(path: &str) -> String {
    if cfg!(windows) { path.replace('\\', "/").to_lowercase() } else { path.to_owned() }
}

/// Where a text has the path of a repository, or of something in it. People do
/// not put those with a space in quotes, so they are in no list of words.
fn within(text: &str, path: &str) -> Option<usize> {
    let ends = |at: &usize| {
        let mut after = text[at + path.len()..].chars();
        is_edge(after.next(), after.next())
    };
    text.match_indices(path).map(|(at, _)| at).find(|at| !path.is_empty() && ends(at))
}

/// Where a text names a repository, both in lower case.
fn named(text: &str, name: &str) -> Option<usize> {
    if name.chars().count() < 2 {
        return None;
    }
    let (ordinary, own) = (is_ordinary(name), is_own(name));
    let named = |at: usize| {
        let (before, after) = (&text[..at], &text[at + name.len()..]);
        let whole = is_edge(before.chars().next_back(), None)
            && is_edge(after.chars().next(), after.chars().nth(1));
        whole && (!ordinary && (own || leads_to(before)) || is_marked(before, after))
    };
    text.match_indices(name).map(|(at, _)| at).find(|at| named(*at))
}

/// Parts of a name would make it another one. A dot ends a sentence unless
/// something follows it.
fn is_edge(c: Option<char>, then: Option<char>) -> bool {
    match c {
        None => true,
        Some('.') => then.is_none_or(|then| !then.is_alphanumeric()),
        Some(c) => !(c.is_alphanumeric() || c == '-' || c == '_'),
    }
}

/// Folder names that people also use for what is inside another repository, and
/// words that often follow those of [`leads_to`].
fn is_ordinary(name: &str) -> bool {
    const WORDS: &str = "\
        admin agent agents android api apis app application applications apps assets auth back \
        back-end backend backup billing blog bot build calendar case chat checkout cli client \
        clients code common company component components config core course customer customers \
        dashboard data database default demo deploy design desktop dev docs documentation \
        e-mail editor email engine example examples export file files first form forms \
        front-end frontend game games general git hello home image images import infra ios \
        landing last learn lib library list login mail main media menu message messages mobile \
        model models module modules music new next notes office old order orders outils \
        package packages page pages payment payments phone photos place platform player \
        playground plugin plugins portfolio product production products profile project \
        projects projekt projekte projet projets prototype python react release repo report \
        reports rust same sandbox script scripts sdk search seite server servers serveur \
        service services settings setup shared shop site sites source src staging start store \
        style styles support sync system table tasks team temp template templates test testing \
        tests theme time tmp to-do todo tool tools top ui update user users utils video videos \
        web website websites work worker workers workspace world";
    name.chars().count() < 4 || WORDS.split(' ').any(|word| word == name)
}

/// Not written like a word.
fn is_own(name: &str) -> bool {
    name.contains(|c: char| matches!(c, '-' | '_' | '.') || c.is_ascii_digit())
}

/// Ends with a word after which people say where something is, in a few
/// languages: "the typo in", "la faute dans".
fn leads_to(before: &str) -> bool {
    const WORDS: &str = "\
        in on of for to the \
        dans sur de du des pour à au aux le la les \
        im auf von vom für zu zum zur der die das dem den \
        en del para al el los las";
    let word = before.split_whitespace().next_back().unwrap_or_default();
    let word = word.trim_start_matches(|c: char| !c.is_alphanumeric());
    before.ends_with(char::is_whitespace) && WORDS.split(' ').any(|known| known == word)
}

/// In quotes, after an `@`, or next to a word that says what it is.
fn is_marked(before: &str, after: &str) -> bool {
    const QUOTES: &[char] = &['`', '"', '\'', '“', '”', '«', '»', '‘', '’'];
    const KINDS: &str =
        "repo repository project codebase projet dépôt projekt proyecto repositorio";
    let is_kind = |word: Option<&str>| {
        let word = word.unwrap_or_default().trim_matches(|c: char| !c.is_alphanumeric());
        KINDS.split(' ').any(|kind| kind == word)
    };
    (before.ends_with(QUOTES) && after.starts_with(QUOTES))
        || before.ends_with('@')
        || is_kind(before.split_whitespace().next_back())
        || is_kind(after.split_whitespace().next())
}

/// Everything between spaces and brackets, without the punctuation of the
/// sentence around it, and everything in quotes as a whole.
fn words(text: &str) -> Vec<(Range<usize>, &str)> {
    let mut found = Vec::new();
    for quote in ['"', '`', '\''] {
        let mut open = None;
        for (at, _) in text.match_indices(quote) {
            match open.take() {
                Some(from) if at > from && !text[from..at].contains('\n') => {
                    found.push((from..at, &text[from..at]));
                }
                _ => open = Some(at + quote.len_utf8()),
            }
        }
    }
    let separates = |c: char| c.is_whitespace() || "()[]<>{}\"`,;“”".contains(c);
    let mut from = 0;
    for part in text.split(separates) {
        let inner = part.trim_matches(|c| ".:!?'*".contains(c));
        // A dot can begin a path, but those are not whole ones.
        let at = from + part.find(inner).unwrap_or_default();
        if !inner.is_empty() {
            found.push((at..at + inner.len(), inner));
        }
        from += part.len();
        from += text[from..].chars().next().map_or(0, char::len_utf8);
    }
    found
}

/// A whole path. What it leads to is for others to find out.
fn path(word: &str, home: &std::path::Path) -> Option<PathBuf> {
    let separator = |c: char| c == '/' || cfg!(windows) && c == '\\';
    if let Some(rest) = word.strip_prefix('~') {
        let inside = rest.starts_with(separator) && rest.len() > 1;
        return inside.then(|| home.join(rest.trim_start_matches(separator)));
    }
    // How Windows writes a long one.
    let word = word.strip_prefix(r"\\?\").filter(|rest| !rest.starts_with("UNC")).unwrap_or(word);
    let path = PathBuf::from(word);
    // `/` alone, or a slash command.
    let deep = word.matches(separator).count() > 1;
    (path.is_absolute() && deep && !word.starts_with("//") && !word.starts_with(r"\\"))
        .then_some(path)
}

impl Address {
    /// Any way in which people write where a repository is. Nothing that is
    /// clearly something else, and nothing with a password in it.
    pub fn parse(word: &str) -> Option<Self> {
        let lower = word.to_ascii_lowercase();
        let after = |scheme: &str| lower.starts_with(scheme).then(|| &word[scheme.len()..]);
        if let Some(rest) = after("https://").or_else(|| after("http://")) {
            return Self::page(rest, lower.starts_with("https://"));
        }
        if let Some(rest) = after("ssh://") {
            let (host, path) = rest.split_once('/')?;
            let (user, host) = host.split_once('@').unwrap_or(("", host));
            return Self::new(word, host, path).filter(|_| !user.contains(':'));
        }
        if let Some(rest) = word.strip_prefix("git@") {
            let (host, path) = rest.split_once(':')?;
            return Self::new(word, host, path);
        }
        let known = HOSTS
            .iter()
            .any(|host| lower.strip_prefix(host).is_some_and(|rest| rest.starts_with('/')));
        known.then(|| Self::page(word, true)).flatten()
    }

    /// A page of a repository leads to the repository.
    fn page(rest: &str, secure: bool) -> Option<Self> {
        let rest = rest.split(['?', '#']).next()?;
        let (host, path) = rest.split_once('/').filter(|(host, _)| !host.contains('@'))?;
        let plain = host.to_ascii_lowercase();
        let plain = plain.strip_prefix("www.").unwrap_or(&plain);
        if !HOSTS.contains(&plain) {
            return Self::new(&format!("https://{rest}"), host, path)
                .filter(|_| secure && path.trim_end_matches('/').ends_with(".git"));
        }
        // Groups nest on GitLab, and what follows the repository says so.
        let path = path.split("/-/").next()?;
        let mut parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
        if plain != "gitlab.com" {
            parts.truncate(2);
        }
        if parts.len() < 2 || PAGES.contains(&parts[0].to_ascii_lowercase().as_str()) {
            return None;
        }
        let path = parts.join("/");
        Self::new(&format!("https://{plain}/{path}"), plain, &path)
    }

    fn new(url: &str, host: &str, path: &str) -> Option<Self> {
        let host = host.to_ascii_lowercase();
        let host = host.split_once(':').map_or(host.as_str(), |(name, _)| name);
        let path = path.trim_matches('/');
        let path = path.strip_suffix(".git").unwrap_or(path);
        let name = path.rsplit('/').next()?;
        let plain = |text: &str, more: &str| {
            text.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '~' || c == '_')
                && text.chars().all(|c| c.is_ascii_alphanumeric() || more.contains(c))
        };
        let fits = plain(host, ".-")
            && plain(path, "._-/~")
            && plain(name, "._-")
            && !path.split('/').any(|part| part.starts_with('.') || part.is_empty())
            && name.len() <= 100;
        fits.then(|| Self {
            url: url.to_owned(),
            name: name.to_owned(),
            id: format!("{host}/{path}").to_ascii_lowercase(),
        })
    }

    /// Of an address as a repository has it in its settings.
    pub fn id_of(url: &str) -> Option<String> {
        if let Some(address) = Self::parse(url) {
            return Some(address.id);
        }
        // With a user, or on a host where a page would prove nothing.
        let rest = url.split_once("://").map_or(url, |(_, rest)| rest);
        let (host, path) = rest.split_once('/').or_else(|| rest.split_once(':'))?;
        let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
        let (host, path) = match host.split_once(':') {
            // `user@host:owner/name`
            Some((name, part)) if !part.is_empty() && !part.bytes().all(|b| b.is_ascii_digit()) => {
                (name, format!("{part}/{path}"))
            }
            _ => (host, path.to_owned()),
        };
        Self::new(url, host, &path).map(|address| address.id)
    }
}

/// A folder name for work that has no repository yet: a few words that say what
/// it is about.
pub(super) fn short_name(text: &str) -> String {
    const EMPTY: &[&str] = &[
        "a",
        "an",
        "the",
        "me",
        "my",
        "please",
        "can",
        "could",
        "you",
        "i",
        "want",
        "need",
        "to",
        "build",
        "create",
        "make",
        "write",
        "start",
        "develop",
        "implement",
        "new",
        "simple",
        "some",
        "for",
        "with",
        "that",
        "and",
        "us",
        "we",
        "let",
        "s",
        "hi",
        "hello",
        "hey",
    ];
    let line = text.lines().find(|line| !line.trim().is_empty()).unwrap_or_default();
    let slug = git::branch_slug(line);
    let all = || slug.split('-');
    let said: Vec<_> = all().skip_while(|word| EMPTY.contains(word)).collect();
    let words = if said.is_empty() { all().collect() } else { said };
    let mut name = String::new();
    for word in words.into_iter().take(4) {
        if name.len() + word.len() > 32 && !name.is_empty() {
            break;
        }
        if !name.is_empty() {
            name.push('-');
        }
        name.push_str(&word[..word.len().min(32)]);
    }
    // What a title without Latin letters becomes.
    if name == "task" && !line.to_ascii_lowercase().contains("task") {
        "project".into()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn mentions(text: &str) -> Mentions {
        Mentions::of(text, Path::new("/home/me"))
    }

    #[test]
    fn understands_how_people_write_addresses() {
        for (word, url, id) in [
            ("https://github.com/a/repo.git", "https://github.com/a/repo.git", "github.com/a/repo"),
            ("https://www.GitHub.com/A/Repo", "https://github.com/A/Repo", "github.com/a/repo"),
            ("http://github.com/a/repo/", "https://github.com/a/repo", "github.com/a/repo"),
            ("github.com/a/repo", "https://github.com/a/repo", "github.com/a/repo"),
            (
                "https://github.com/a/repo/issues/12?x=1#note",
                "https://github.com/a/repo",
                "github.com/a/repo",
            ),
            (
                "https://gitlab.com/g/sub/repo/-/tree/main",
                "https://gitlab.com/g/sub/repo",
                "gitlab.com/g/sub/repo",
            ),
            (
                "git@github.com:a/my.repo.git",
                "git@github.com:a/my.repo.git",
                "github.com/a/my.repo",
            ),
            ("ssh://git@host:22/a/repo", "ssh://git@host:22/a/repo", "host/a/repo"),
            ("https://git.host.io/a/b.git", "https://git.host.io/a/b.git", "git.host.io/a/b"),
        ] {
            let address = Address::parse(word).unwrap_or_else(|| panic!("{word}"));
            assert_eq!((address.url.as_str(), address.id.as_str()), (url, id), "{word}");
            assert_eq!(Address::id_of(word).as_deref(), Some(id), "{word}");
        }
        for word in [
            "https://github.com/a",
            "https://github.com/orgs/a",
            "https://example.com/a/b",
            "http://host/a/b.git",
            "https://user:secret@host/a/b.git",
            "ssh://git:secret@host/a/b",
            "git@host:--upload-pack=x",
            "git@host:../../x",
            "ext::sh",
            "a/b",
        ] {
            assert_eq!(Address::parse(word), None, "{word}");
        }
        assert_eq!(Address::id_of("https://me@host/a/b.git").as_deref(), Some("host/a/b"));
        assert_eq!(Address::id_of("me@host:a/b.git").as_deref(), Some("host/a/b"));
        assert_eq!(Address::id_of("C:\\repos\\x"), None);
    }

    #[test]
    fn finds_paths_and_addresses_in_sentences() {
        let root = if cfg!(windows) { "C:" } else { "" };
        let text = format!(
            "Look at ({root}/work/app/src), \"{root}/my work/x y\" and ~/code/z. Like \
             https://github.com/a/b/pull/3, not https://example.com/elevenex-site or /help."
        );
        let found = mentions(&text);
        let paths: Vec<_> = found.paths.iter().map(|path| path.to_str().unwrap()).collect();
        let (one, two) = (format!("{root}/work/app/src"), format!("{root}/my work/x y"));
        let home = Path::new("/home/me").join("code/z");
        assert_eq!(paths.len(), 3, "{paths:?}");
        assert!(paths.contains(&one.as_str()) && paths.contains(&two.as_str()));
        assert!(paths.contains(&home.to_str().unwrap()));
        if cfg!(windows) {
            let long = mentions(r"Look at \\?\C:\work\app and \\?\UNC\nas\app");
            assert_eq!(long.paths, [Path::new(r"C:\work\app")]);
        }
        assert_eq!(found.addresses.len(), 1);
        assert_eq!(found.addresses[0].1.id, "github.com/a/b");
        let named = found.first([("elevenex-site", "")].into_iter());
        assert_eq!(named, None, "a part of an address is no name");
    }

    #[derive(serde::Deserialize)]
    struct Example {
        text: String,
        /// The last used first.
        repositories: Vec<String>,
        /// Otherwise the message names none of them.
        expected: Option<String>,
    }

    #[test]
    fn a_message_names_the_repository_that_the_examples_say() {
        let examples: Vec<Example> = serde_json::from_str(include_str!("mentions.json")).unwrap();
        assert!(examples.len() > 25);
        let wrong: Vec<_> = examples
            .iter()
            .filter_map(|Example { text, repositories, expected }| {
                let named = mentions(text).first(repositories.iter().map(|name| (&**name, "")));
                let named = named.map(|(_, index)| &repositories[index]);
                (named != expected.as_ref()).then(|| format!("{text}: {named:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn names_are_whole_words_in_any_script() {
        for (text, name, is) in [
            ("Œuvre über-tool İ my-tool", "my-tool", true),
            ("Œuvre émy-tool", "my-tool", false),
            ("In x", "x", false),
            ("In   (the\nelevenex)", "elevenex", true),
            ("Commit, then", "", false),
        ] {
            assert_eq!(mentions(text).first([(name, "")].into_iter()).is_some(), is, "{text}");
        }
        let tools = [("other", ""), ("my-tool", "/a/my-tool"), ("my-tool", "/b c/my-tool")];
        let first = |text: &str| mentions(text).first(tools.into_iter()).map(|(_, at)| at);
        assert_eq!(first("Fix my-tool"), Some(1), "the last used");
        assert_eq!(first("Fix /b c/my-tool/src/x.rs, please"), Some(2), "not only the name");
        let atlas = [("other", "/b c/other"), ("atlas", "/b c/atlas")];
        let first = |text: &str| mentions(text).first(atlas.into_iter()).map(|(_, at)| at);
        assert_eq!(first("Fix /b c/atlas/src/x.rs, please"), Some(1), "a path with a space");
        assert_eq!(first("Fix /b c/atlas-kit/x.rs"), None);
    }

    #[test]
    fn names_new_work_in_a_few_words() {
        for (text, name) in [
            ("Build me a todo app with React\nand more", "todo-app-with-react"),
            ("\n\n  Hello!", "hello"),
            ("Please create a website for my grandmother's bakery", "website-for-my-grandmother"),
            ("日本語", "project"),
            (
                "Donaudampfschifffahrtselektrizitätenhauptbetrieb",
                "donaudampfschifffahrtselektrizit",
            ),
            ("", "project"),
        ] {
            assert_eq!(short_name(text), name, "{text}");
        }
    }
}
