//! What a message says about where its work is: a path, the address of a
//! repository, or the name of one that is known. Pure text; nothing is opened.

use std::{ops::Range, path::PathBuf};

/// Something in a text that may name a repository, by where it begins.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Mentions {
    pub paths: Vec<PathBuf>,
    pub addresses: Vec<(usize, Address)>,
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
        let mut found = Self { rest: text.to_owned(), ..Self::default() };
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

    /// Where the message names a repository that is called this, if it does. A
    /// name that is also an ordinary word has to be marked as one.
    pub fn named(&self, name: &str) -> Option<usize> {
        if name.chars().count() < 2 {
            return None;
        }
        let text = self.rest.to_lowercase();
        let name = name.to_lowercase();
        // Lower case can have another length, in which case places are not exact.
        let mut from = 0;
        while let Some(at) = text[from..].find(&name).map(|at| at + from) {
            let (before, after) = (&text[..at], &text[at + name.len()..]);
            if is_edge(before.chars().next_back(), None)
                && is_edge(after.chars().next(), after.chars().nth(1))
                && (!is_ordinary(&name) || is_marked(before, after))
            {
                return Some(at);
            }
            from = at + name.len();
        }
        None
    }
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

/// Folder names that people also use for what is inside another repository.
fn is_ordinary(name: &str) -> bool {
    const WORDS: &[&str] = &[
        "admin",
        "agent",
        "agents",
        "android",
        "api",
        "app",
        "apps",
        "assets",
        "auth",
        "back",
        "backend",
        "blog",
        "bot",
        "chat",
        "cli",
        "client",
        "code",
        "common",
        "config",
        "core",
        "dashboard",
        "data",
        "database",
        "demo",
        "design",
        "desktop",
        "dev",
        "docs",
        "engine",
        "example",
        "examples",
        "frontend",
        "game",
        "git",
        "home",
        "infra",
        "ios",
        "landing",
        "lib",
        "library",
        "login",
        "main",
        "mobile",
        "new",
        "notes",
        "old",
        "package",
        "phone",
        "playground",
        "plugin",
        "portfolio",
        "project",
        "projects",
        "python",
        "react",
        "repo",
        "rust",
        "sandbox",
        "script",
        "scripts",
        "sdk",
        "server",
        "service",
        "shared",
        "shop",
        "site",
        "src",
        "store",
        "template",
        "templates",
        "temp",
        "test",
        "tests",
        "theme",
        "tmp",
        "todo",
        "tool",
        "tools",
        "ui",
        "utils",
        "web",
        "website",
        "work",
        "worker",
        "workspace",
    ];
    name.chars().count() < 4 || WORDS.contains(&name)
}

/// In quotes, after an `@`, or next to a word that says what it is.
fn is_marked(before: &str, after: &str) -> bool {
    const QUOTES: &[char] = &['`', '"', '\'', '“', '”', '«', '»', '‘', '’'];
    const KINDS: &[&str] = &["repo", "repository", "project", "codebase"];
    let is_kind = |word: Option<&str>| {
        let word = word.unwrap_or_default().trim_matches(|c: char| !c.is_alphanumeric());
        KINDS.contains(&word)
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
             https://github.com/a/b/pull/3, not https://example.com/elevenex or /help."
        );
        let found = mentions(&text);
        let paths: Vec<_> = found.paths.iter().map(|path| path.to_str().unwrap()).collect();
        let (one, two) = (format!("{root}/work/app/src"), format!("{root}/my work/x y"));
        let home = Path::new("/home/me").join("code/z");
        assert_eq!(paths.len(), 3, "{paths:?}");
        assert!(paths.contains(&one.as_str()) && paths.contains(&two.as_str()));
        assert!(paths.contains(&home.to_str().unwrap()));
        assert_eq!(found.addresses.len(), 1);
        assert_eq!(found.addresses[0].1.id, "github.com/a/b");
        assert_eq!(found.named("elevenex"), None, "a part of an address is no name");
    }

    #[test]
    fn a_name_is_a_whole_word_and_an_ordinary_word_has_to_be_marked() {
        for (text, name, is) in [
            ("Fix the login in elevenex.", "elevenex", true),
            ("Fix Elevenex, please", "elevenex", true),
            ("In acme/elevenex the build fails", "elevenex", true),
            ("The elevenex-site is down", "elevenex", false),
            ("See elevenex.dev", "elevenex", false),
            ("Fix the app", "app", false),
            ("Fix the app repo", "app", true),
            ("In the repository app, fix it", "app", true),
            ("Fix `app` first", "app", true),
            ("Fix “app” first", "app", true),
            ("Don't test it", "test", false),
            ("Work on @docs now", "docs", true),
            ("Œuvre über-tool İ my-tool", "my-tool", true),
            ("x", "x", false),
        ] {
            assert_eq!(mentions(text).named(name).is_some(), is, "{text}");
        }
        let text = mentions("Move it from beta-kit to alpha-kit");
        assert!(text.named("beta-kit") < text.named("alpha-kit"));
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
