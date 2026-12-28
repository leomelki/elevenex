#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::{Life, Result};
use files::{FileHits, NameQuery, Root, Search, TextQuery, Watches};
use futures_util::StreamExt;
use std::{
    fs,
    sync::Arc,
    time::{Duration, Instant},
};
use support::{Git, Place, at, commit_all, link_folder, repository};

/// Git takes its time to find the files it does not know.
struct Slow(Git);
impl files::GitFiles for Slow {
    fn files<'a>(
        &'a self,
        root: &'a std::path::Path,
        pick: files::Pick<'a>,
    ) -> files::Answer<'a, bytes::Bytes> {
        Box::pin(async move {
            if matches!(pick, files::Pick::Untracked) {
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
            self.0.files(root, pick).await
        })
    }
    fn ignored<'a>(
        &'a self,
        root: &'a std::path::Path,
        paths: &'a [String],
    ) -> files::Answer<'a, Vec<String>> {
        self.0.ignored(root, paths)
    }
}

struct Setup {
    place: Place,
    search: Search,
    watches: Watches,
    life: Life,
}

async fn setup(files: &[(&str, &str)]) -> Setup {
    setup_with(files, Git::default()).await
}
async fn setup_with(files: &[(&str, &str)], git: impl files::GitFiles) -> Setup {
    let place = Place::new().await;
    repository(&place);
    for (path, text) in files {
        place.put(path, text);
    }
    commit_all(&place);
    let (git, life) = (Arc::new(git), Life::new());
    let watches = Watches::new(&life, git.clone());
    Setup { search: Search::new(&life, git, watches.clone()), place, watches, life }
}

impl Setup {
    async fn names(&self, text: &str) -> Vec<String> {
        let query = NameQuery { text: text.into(), limit: 50, ..Default::default() };
        let found = self.search.names(&self.place.root, query).await.unwrap();
        found.paths.iter().map(ToString::to_string).collect()
    }
    /// Ask until the answer is right. Changes take a moment to be noticed.
    async fn eventually(&self, text: &str, wanted: &[&str]) {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let found = self.names(text).await;
            if found == wanted {
                return;
            }
            assert!(Instant::now() < until, "{text}: wanted {wanted:?}, found {found:?}");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
    async fn text(&self, query: TextQuery) -> Result<(Vec<FileHits>, files::Omitted)> {
        let mut hits = self.search.text(&self.place.root, query).await?;
        let mut all = Vec::new();
        while let Some(file) = hits.next().await {
            all.push(file);
        }
        all.sort_by(|a, b| a.path.cmp(&b.path));
        Ok((all, hits.omitted()))
    }
}

fn query(text: &str) -> TextQuery {
    TextQuery { text: text.into(), limit: 1000, ..Default::default() }
}
fn paths(hits: &[FileHits]) -> Vec<&str> {
    hits.iter().map(|file| file.path.as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn names_follow_the_checkout_as_it_changes() {
    let setup = setup(&[
        (".gitignore", "/target/\n*.tmp\n"),
        ("src/main.rs", ""),
        ("src/lib.rs", ""),
        ("src/old/legacy.rs", ""),
        ("src/old/other.rs", ""),
        ("docs/guide.md", ""),
    ])
    .await;
    let place = &setup.place;
    place.put("target/debug/main.rs", "");
    place.put("untracked/main_notes.md", "");
    // The untracked file is there from the start, ignored ones never are.
    setup.eventually("main", &["src/main.rs", "untracked/main_notes.md"]).await;

    place.put("src/fresh.rs", "");
    setup.eventually("fresh", &["src/fresh.rs"]).await;
    place.put("src/fresh.tmp", "");
    fs::remove_file(place.task().join("src/lib.rs")).unwrap();
    setup.eventually("lib", &[]).await;
    fs::rename(place.task().join("src/old"), place.task().join("src/new")).unwrap();
    setup.eventually("legacy", &["src/new/legacy.rs"]).await;
    fs::remove_file(place.task().join("src/new/legacy.rs")).unwrap();
    setup.eventually("legacy", &[]).await;
    // Back under the old name, with other contents than the index remembers.
    place.put("src/old/legacy.rs", "");
    setup.eventually("legacy", &["src/old/legacy.rs"]).await;
    setup.eventually("other", &["src/new/other.rs"]).await;
    assert_eq!(setup.names("fresh").await, ["src/fresh.rs"]);
    // A new rule hides what was visible.
    place.put(".gitignore", "/target/\n/untracked/\n");
    setup.eventually("main", &["src/main.rs"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn names_respect_folder_patterns_and_limit() {
    let mut files: Vec<(String, &str)> = (0..300).map(|n| (format!("a/f{n:03}.ts"), "")).collect();
    files.extend([("b/f.ts".into(), ""), ("b/f.js".into(), ""), (".gitignore".into(), "/c/")]);
    let files: Vec<(&str, &str)> = files.iter().map(|(path, text)| (&**path, *text)).collect();
    let setup = setup(&files).await;
    setup.place.put("c/f.ts", "");
    let ask = async |query: NameQuery| setup.search.names(&setup.place.root, query).await.unwrap();
    let base = || NameQuery { text: "f".into(), limit: 20, ..Default::default() };
    let first = ask(base()).await;
    assert_eq!((first.paths.len(), first.more), (20, true));
    let walked = ask(NameQuery { ignored: true, exclude: vec!["c".into()], ..base() }).await;
    assert_eq!(walked.paths, first.paths, "equal scores keep the same order on disk");
    assert!(walked.more);
    let below = ask(NameQuery { folder: at("b"), ..base() }).await;
    assert_eq!((below.paths.len(), below.more), (2, false));
    let scripts = ask(NameQuery { include: vec!["*.js".into()], ..base() }).await;
    assert_eq!(scripts.paths, [at("b/f.js")]);
    let without = ask(NameQuery { exclude: vec!["**/a".into(), "*.js".into()], ..base() }).await;
    assert_eq!(without.paths, [at("b/f.ts")]);
    let all = ask(NameQuery { ignored: true, exclude: vec!["a".into()], ..base() }).await;
    assert_eq!(all.paths, [at("b/f.js"), at("b/f.ts"), at("c/f.ts")]);
}

#[tokio::test(flavor = "multi_thread")]
async fn text_reports_exact_positions_and_skips_what_it_should() {
    let setup = setup(&[
        (".gitignore", "/ignored/\n"),
        ("a.txt", "one\r\nsay é😀 Needle and needle\r\n"),
        ("deep/b.txt", "NEEDLES"),
        ("long.min.js", &format!("{}needle{}", "é".repeat(5000), "x".repeat(5000))),
        ("binary.bin", "needle\0needle"),
        ("empty", ""),
    ])
    .await;
    let place = &setup.place;
    place.put("ignored/c.txt", "needle");
    place.put("untracked.txt", "needle");
    let utf16: Vec<u8> = [0xff, 0xfe]
        .into_iter()
        .chain("a\nneedle".encode_utf16().flat_map(u16::to_le_bytes))
        .collect();
    place.put("wide.txt", utf16);
    link_folder(&place.outside(), &place.task().join("escape"));
    fs::write(place.outside().join("d.txt"), "needle").unwrap();

    let (hits, omitted) = setup.text(query("needle")).await.unwrap();
    assert_eq!(paths(&hits), ["a.txt", "deep/b.txt", "long.min.js", "untracked.txt", "wide.txt"]);
    assert_eq!(omitted, files::Omitted::default());
    let first = &hits[0].hits;
    assert_eq!(first.len(), 2);
    // `é` is one unit and the emoji two, as an editor counts.
    assert_eq!((first[0].line, first[0].start, first[0].end), (1, 8, 14));
    assert_eq!((first[1].line, first[1].start), (1, 19));
    assert_eq!(first[0].preview, "say é😀 Needle and needle");
    let long = &hits[2].hits[0];
    assert_eq!((long.line, long.start, long.end), (0, 5000, 5006));
    assert!(
        long.preview.len() <= 2100
            && long.preview.chars().nth(long.start - long.preview_start) == Some('n')
    );
    assert_eq!((hits[4].hits[0].line, hits[4].hits[0].start), (1, 0));

    let exact = setup.text(TextQuery { case_sensitive: true, word: true, ..query("needle") });
    assert_eq!(paths(&exact.await.unwrap().0), ["a.txt", "untracked.txt", "wide.txt"]);
    let below = setup.text(TextQuery { folder: at("deep"), ..query("needle") });
    assert_eq!(paths(&below.await.unwrap().0), ["deep/b.txt"]);
    let some = setup.text(TextQuery {
        include: vec!["*.txt".into()],
        exclude: vec!["deep".into()],
        ..query("needle")
    });
    assert_eq!(paths(&some.await.unwrap().0), ["a.txt", "untracked.txt", "wide.txt"]);
    let all = setup.text(TextQuery { ignored: true, ..query("needle") }).await.unwrap().0;
    assert!(paths(&all).contains(&"ignored/c.txt"));
    assert!(!paths(&all).iter().any(|path| path.starts_with("escape") || path.contains(".git/")));
}

#[tokio::test(flavor = "multi_thread")]
async fn text_stops_at_its_limit_and_when_nobody_listens() {
    let files: Vec<(String, String)> =
        (0..2000).map(|n| (format!("d{}/f{n}.txt", n % 40), "needle\n".repeat(50))).collect();
    let files: Vec<(&str, &str)> = files.iter().map(|(path, text)| (&**path, &**text)).collect();
    let setup = setup(&files).await;
    let (hits, omitted) = setup.text(TextQuery { limit: 350, ..query("needle") }).await.unwrap();
    assert_eq!(hits.iter().map(|file| file.hits.len()).sum::<usize>(), 350);
    assert!(omitted.matches);
    // More searches at once than may run: earlier ones must make room when dropped.
    for _ in 0..12 {
        let mut hits = setup.search.text(&setup.place.root, query("needle")).await.unwrap();
        hits.next().await.unwrap();
    }
    setup.place.put("huge.txt", vec![b'x'; 9 * 1024 * 1024]);
    let until = Instant::now() + Duration::from_secs(10);
    while setup.text(query("nothing like it")).await.unwrap().1.large_files == 0 {
        assert!(Instant::now() < until, "a file left out for its size is mentioned");
    }
    assert!(setup.text(query("")).await.unwrap_err().has_code("invalid-pattern"));
    assert!(setup.text(query("two\nlines")).await.unwrap_err().has_code("invalid-pattern"));
}

#[tokio::test(flavor = "multi_thread")]
async fn keeping_finished_searches_for_their_counts_does_not_hold_a_slot() {
    let setup = setup(&[("a", "needle")]).await;
    let mut finished = Vec::new();
    for _ in 0..4 {
        let next = setup.search.text(&setup.place.root, query("needle"));
        let mut hits = tokio::time::timeout(Duration::from_secs(5), next).await.unwrap().unwrap();
        assert_eq!(hits.next().await.unwrap().hits.len(), 1);
        assert!(hits.next().await.is_none());
        finished.push(hits);
    }
    assert!(finished.iter().all(|hits| !hits.omitted().matches));
}

#[tokio::test(flavor = "multi_thread")]
async fn half_a_list_never_says_that_there_is_no_such_file() {
    let setup = setup_with(&[("known.rs", "")], Slow(Git::default())).await;
    setup.place.put("new.rs", "");
    let query = |text: &str| NameQuery { text: text.into(), limit: 5, ..Default::default() };
    // What is known does not wait.
    let early = setup.search.names(&setup.place.root, query("rs")).await.unwrap();
    assert_eq!((early.paths, early.listing), (vec![at("known.rs")], true));
    assert_eq!(setup.names("new").await, ["new.rs"]);
    assert_eq!(setup.names("nothing").await, [""; 0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn typing_on_does_not_restart_the_listing_and_release_lets_go() {
    let setup = setup(&[("src/a.rs", "")]).await;
    for _ in 0..20 {
        let query = NameQuery { text: "a".into(), limit: 5, ..Default::default() };
        let asked = setup.search.names(&setup.place.root, query);
        let _ = tokio::time::timeout(Duration::from_millis(3), asked).await;
    }
    assert_eq!(setup.names("a").await, ["src/a.rs"]);
    assert_eq!(setup.search.size(&setup.place.root).unwrap().0, 1);
    setup.search.release(&setup.place.root);
    setup.watches.release(&setup.place.root).await;
    assert!(setup.search.size(&setup.place.root).is_none());
    fs::remove_dir_all(setup.place.task()).unwrap();
    let query = NameQuery { text: "a".into(), limit: 5, ..Default::default() };
    let gone = setup.search.names(&setup.place.root, query).await.unwrap_err();
    assert!(gone.has_code("root-changed"), "{gone:?}");
    assert!(setup.life.close(Duration::from_secs(5)).await);
    let _ = Root::open(setup.place.outside()).await.unwrap();
}
