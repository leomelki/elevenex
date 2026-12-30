//! `cargo test --release -p files --test bench -- --ignored --nocapture`
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::Life;
use files::{NameQuery, Root, Search, TextQuery, Watches};
use futures_util::StreamExt;
use std::{
    fs,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use support::{Git, Place, git, repository};

const FILES: usize = 100_000;
const WORDS: [&str; 24] = [
    "user", "session", "index", "render", "branch", "commit", "worker", "stream", "cache", "token",
    "layout", "button", "dialog", "query", "schema", "store", "router", "panel", "status",
    "report", "config", "client", "server", "helper",
];

/// Repeatable pseudo-random numbers, so runs can be compared.
struct Dice(u64);
impl Dice {
    fn roll(&mut self, below: usize) -> usize {
        self.0 =
            self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % below
    }
    fn word(&mut self) -> &'static str {
        WORDS[self.roll(WORDS.len())]
    }
}

fn create(task: &Path) -> u64 {
    let threads = 8;
    let sizes: Vec<_> = (0..threads)
        .map(|part| {
            let task = task.to_owned();
            std::thread::spawn(move || {
                let (mut dice, mut bytes) = (Dice(part as u64 + 1), 0);
                let mut folder = task.clone();
                for n in 0..FILES / threads {
                    if n % 12 == 0 {
                        folder = task.join(format!("pkg{:02}", dice.roll(40)));
                        for _ in 0..2 + dice.roll(4) {
                            folder.push(format!("{}-{}", dice.word(), dice.roll(9)));
                        }
                        folder.push(format!("{}{part}{n}", dice.word()));
                        fs::create_dir_all(&folder).unwrap();
                    }
                    let mut text = String::new();
                    for line in 0..10 + dice.roll(250) {
                        let (a, b, c) = (dice.word(), dice.word(), dice.roll(1000));
                        text += &format!(
                            "  const {a}{line} = await {b}.get({c}); // {}\n",
                            dice.word()
                        );
                    }
                    if dice.roll(2000) == 0 {
                        text += "a rare NeedleInTheHaystack here\n";
                    }
                    bytes += text.len() as u64;
                    let name = format!(
                        "{}-{}{n}.{}",
                        dice.word(),
                        dice.word(),
                        ["ts", "rs", "css"][n % 3]
                    );
                    fs::write(folder.join(name), text).unwrap();
                }
                bytes
            })
        })
        .collect();
    sizes.into_iter().map(|part| part.join().unwrap()).sum()
}

/// Fill Git's index without storing contents, which would take minutes.
fn track_everything(task: &Path) {
    use std::io::Write;
    let names = git(task, &["ls-files", "-z", "--others"]);
    let mut child = std::process::Command::new("git")
        .current_dir(task)
        .args(["update-index", "-z", "--index-info"])
        .stdin(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut entries = Vec::new();
    for name in names.split(|byte| *byte == 0).filter(|name| !name.is_empty()) {
        entries.extend_from_slice(b"100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0\t");
        entries.extend_from_slice(name);
        entries.push(0);
    }
    child.stdin.take().unwrap().write_all(&entries).unwrap();
    assert!(child.wait().unwrap().success());
}

async fn text(search: &Search, root: &Root, query: TextQuery) -> (usize, Duration, Duration) {
    let started = Instant::now();
    let mut hits = search.text(root, query).await.unwrap();
    let (mut count, mut first) = (0, Duration::MAX);
    while let Some(file) = hits.next().await {
        first = first.min(started.elapsed());
        count += file.hits.len();
    }
    (count, first.min(started.elapsed()), started.elapsed())
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "takes a minute and writes a gigabyte"]
async fn a_large_repository() {
    let place = Place::new().await;
    repository(&place);
    let started = Instant::now();
    let bytes = create(&place.task());
    println!("{FILES} files, {} MB, written in {:?}", bytes / 1_000_000, started.elapsed());
    track_everything(&place.task());
    for n in 0..500 {
        place.put(&format!("fresh/untracked{n}.ts"), "x");
    }

    let life = Life::new();
    let files = Arc::new(Git::default());
    let watches = Watches::new(&life, files.clone());
    let search = Search::new(&life, files, watches);
    let ask = |text: &str| NameQuery { text: text.into(), limit: 100, ..Default::default() };
    let started = Instant::now();
    let first = search.names(&place.root, ask("sessionstore")).await.unwrap();
    println!(
        "first name query, building the index: {:?} (complete: {})",
        started.elapsed(),
        !first.listing
    );
    while search.names(&place.root, ask("untracked7")).await.unwrap().listing {}
    let (count, weight) = search.size(&place.root).unwrap();
    println!(
        "complete after {:?}: {count} files, {weight} bytes, {:.1} per file",
        started.elapsed(),
        weight as f64 / count as f64
    );

    for query in [
        "s",
        "se",
        "session",
        "sessionstore",
        "sst",
        "pkg07 button",
        "user/index",
        "zzzz",
        "session-9 stream1.ts",
    ] {
        let mut times: Vec<Duration> = Vec::new();
        let mut found = 0;
        for _ in 0..30 {
            let started = Instant::now();
            found = search.names(&place.root, ask(query)).await.unwrap().paths.len();
            times.push(started.elapsed());
        }
        times.sort();
        println!(
            "names {query:24} median {:>9.2?}  worst {:>9.2?}  {found} shown",
            times[15], times[29]
        );
    }

    let query = |text: &str| TextQuery { text: text.into(), limit: 2000, ..Default::default() };
    for (label, query) in [
        ("rare, cold", query("NeedleInTheHaystack")),
        ("rare", query("NeedleInTheHaystack")),
        ("rare, exact case", TextQuery { case_sensitive: true, ..query("NeedleInTheHaystack") }),
        ("absent", query("there is no such text")),
        ("common (stops at 2000)", query("await session")),
        ("rare, ignored files too", TextQuery { ignored: true, ..query("NeedleInTheHaystack") }),
    ] {
        let (count, first, total) = text(&search, &place.root, query).await;
        println!("text  {label:24} {count:>5} hits, first {first:>9.2?}, all {total:>9.2?}");
    }
    let started = Instant::now();
    let walked = search
        .names(&place.root, NameQuery { ignored: true, ..ask("sessionstore") })
        .await
        .unwrap();
    println!("names, ignored files too: {:?}, {} shown", started.elapsed(), walked.paths.len());
    for args in [
        vec!["grep", "-I", "-i", "-n", "-F", "--untracked", "NeedleInTheHaystack"],
        vec!["ls-files", "-z", "--cached"],
        vec!["ls-files", "-z", "--others", "--exclude-standard"],
    ] {
        let started = Instant::now();
        git(&place.task(), &args);
        println!("git {}: {:?}", args[..args.len().min(3)].join(" "), started.elapsed());
    }

    // The ripgrep the desktop used to ship, if you have one to compare with.
    if let Some(rg) = std::env::var_os("RG") {
        for (label, text) in [("rare", "NeedleInTheHaystack"), ("absent", "there is no such text")]
        {
            let started = Instant::now();
            let args =
                ["--no-config", "--json", "--hidden", "-i", "-F", "--glob", "!.git", text, "."];
            std::process::Command::new(&rg).current_dir(place.task()).args(args).output().unwrap();
            println!("ripgrep, {label}: {:?}", started.elapsed());
        }
    }

    let path = files::TreePath::parse(&first.paths[0].to_string()).unwrap();
    for (label, rounds) in [("stat", 0), ("read", 1), ("list", 2)] {
        let started = Instant::now();
        for _ in 0..1000 {
            match rounds {
                0 => drop(place.root.stat(&path).await.unwrap()),
                1 => drop(place.root.read(&path).await.unwrap()),
                _ => drop(place.root.list(&path.parent().unwrap(), None, 200).await.unwrap()),
            }
        }
        println!("{label}: {:?} each", started.elapsed() / 1000);
    }
    let started = Instant::now();
    for n in 0..50u32 {
        let current = place.root.read(&path).await.unwrap();
        let text = bytes::Bytes::from(format!("{n}\n").repeat(500));
        place.root.write(&path, text, files::Expected::Digest(current.digest)).await.unwrap();
    }
    println!("read and save: {:?} each", started.elapsed() / 50);
    drop(search);
    life.close(Duration::from_secs(5)).await;
}
