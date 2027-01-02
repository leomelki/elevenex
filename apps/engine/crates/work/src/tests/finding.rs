use super::world::{World, write};
use crate::{History, Home, NewProject, Places, Source, Wanted};
use base::ProjectId;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const LONG: Duration = Duration::from_secs(10);

impl World {
    /// A home folder that is not the test's own, with a history to look in.
    pub fn home(&self) -> PathBuf {
        let home = self.path("home");
        std::fs::create_dir_all(&home).unwrap();
        self.work.look_in(Places {
            home: home.clone(),
            histories: vec![History::Folders(home.join(".claude/projects"))],
            is_remote: |path| path.to_string_lossy().contains("far away"),
        });
        home
    }
    /// An agent worked there.
    fn worked_in(&self, home: &Path, folder: &Path) {
        let folder = serde_json::to_string(folder).unwrap();
        let name = format!(".claude/projects/{}/1.jsonl", base::hex_token(4));
        write(home, &name, &format!("{{\"cwd\":{folder},\"gitBranch\":\"main\"}}\n"));
    }
    pub async fn send_home(&self, text: &str) -> Home {
        let wanted = Wanted { text: text.to_owned(), ..Wanted::default() };
        self.work.home_for(wanted).await.unwrap()
    }
    /// Names of the project and the repository, and the repository's folder.
    pub async fn shown(&self, home: Home) -> (String, String, PathBuf) {
        let detail = self.work.project(home.project).await.unwrap();
        let repos = detail.repositories.items;
        let repo = repos.into_iter().find(|repo| repo.id == home.repo).unwrap();
        (detail.project.name, repo.name, repo.path.into())
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn repositories_are_found_where_work_was_done() {
    let world = World::new().await;
    let (linked, root) = world.repo().await;
    let home = world.home();
    let (used, walked) = (world.folder("home/deep/used"), world.folder("home/walked"));
    let elsewhere = world.folder("elsewhere");
    let tree = world.path("trees/one");
    world.git(&elsewhere, &["worktree", "add", "--quiet", "--detach", tree.to_str().unwrap()]);
    world.worked_in(&home, &used.join("dir"));
    world.worked_in(&home, &tree);
    world.worked_in(&home, &root);
    world.worked_in(&home, &world.path("gone"));
    world.worked_in(&home, &world.path("far away"));
    world.worked_in(&home, &home);
    world.worked_in(&home, &world.folder("home/.cache/copy"));
    world.worked_in(&home, &world.folder(".trees/copy"));
    world.worked_in(&home, &world.folder("home/walked/node_modules/copy"));

    let first = world.work.repositories(Duration::ZERO).await.unwrap();
    assert!(first.searching, "the answer does not wait");
    assert!(first.repositories.iter().any(|one| one.repo_id == Some(linked)));
    let (all, again) = tokio::join!(world.work.repositories(LONG), world.work.repositories(LONG));
    let (all, again) = (all.unwrap(), again.unwrap());
    assert!(!all.searching && all.repositories == again.repositories);
    let mut paths: Vec<_> = all.repositories.iter().map(|one| PathBuf::from(&one.path)).collect();
    paths.sort();
    let mut wanted = vec![root, used, walked, elsewhere];
    wanted.sort();
    assert_eq!(paths, wanted, "worktrees are their repository, and each is there once");
    let times: Vec<_> = all.repositories.iter().map(|one| one.used_at).collect();
    assert!(times.is_sorted_by(|a, b| a >= b), "{times:?}");
    let row = serde_json::to_value(&all.repositories[0]).unwrap();
    assert!(row["usedAt"].is_i64() && row["name"].is_string() && row.get("commonDir").is_none());

    // What was just found is not looked for again.
    world.folder("home/new");
    let cached = world.work.repositories(LONG).await.unwrap();
    assert!(!cached.searching && cached.repositories.len() == 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_any_repository_one_is_made_and_used_from_then_on() {
    let world = World::new().await;
    let home = world.home();
    write(&home, "code/recipe-box/keep.txt", "mine");
    let made = world.send_home("Build a recipe box\nwith photos").await;
    let (project, name, path) = world.shown(made).await;
    assert_eq!((&*project, &*name), ("recipe-box-2", "recipe-box-2"));
    assert_eq!(path, home.join("code/recipe-box-2"));
    assert_eq!(world.git(&path, &["rev-list", "--count", "HEAD"]), "1");
    assert_eq!(std::fs::read_dir(home.join("code/recipe-box")).unwrap().count(), 1);
    assert_eq!(world.send_home("And now search").await, made, "the last used one");

    let world = World::new().await;
    world.home();
    let (one, two) = tokio::join!(world.send_home("One thing"), world.send_home("Another"));
    assert_eq!(one, two, "two first messages do not make two");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_says_which_of_several_repositories() {
    let world = World::new().await;
    let home = world.home();
    let (alpha, beta) = (world.folder("home/alpha"), world.folder("home/work/beta-kit"));
    world.folder("home/web");
    let shown = async |text: &str| world.shown(world.send_home(text).await).await;
    let (project, name, path) = shown("Make the login of beta-kit faster than alpha").await;
    assert_eq!((&*project, &*name, &path), ("beta-kit", "beta-kit", &beta));
    assert_eq!(shown("Fix the web page").await.1, "beta-kit", "an ordinary word");
    assert_eq!(shown("Fix the web repo").await.1, "web");
    let inside = alpha.join("dir/new.txt");
    assert_eq!(shown(&format!("Write {} like beta-kit", inside.display())).await.1, "alpha");
    let missing = home.join("nowhere/x.txt");
    assert_eq!(shown(&format!("Write {} in web", missing.display())).await.1, "alpha");

    // The same repository again is in the same project, and a taken name gets a number.
    assert_eq!(shown("Again something in alpha").await.0, "alpha");
    world.link("gamma", &world.folder("other")).await;
    world.folder("home/gamma/x");
    let gamma = world.path("home/gamma/x").to_str().unwrap().to_owned();
    let wanted = |paths: Vec<String>, project| Wanted { project, paths, text: "beta-kit".into() };
    let x = world.work.home_for(wanted(vec![gamma], None)).await.unwrap();
    assert_eq!(world.shown(x).await.0, "x");
    let second = world.folder("elsewhere/alpha");
    let paths = vec![second.join("dir").to_str().unwrap().to_owned(), beta.display().to_string()];
    let chosen = world.work.home_for(wanted(paths, None)).await.unwrap();
    assert_eq!(world.shown(chosen).await, ("alpha 2".into(), "alpha".into(), second));
    let detail = world.work.project(chosen.project).await.unwrap();
    assert_eq!(detail.repositories.items.len(), 2, "the other path comes along");
    let bad = world.work.home_for(wanted(vec![home.display().to_string()], None)).await;
    assert!(bad.unwrap_err().has_code("not-a-repository"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_keeps_what_is_sent_in_it() {
    let world = World::new().await;
    world.home();
    let (repo, _) = world.repo().await;
    let project = world.work.projects(false, 9, None).await.unwrap().items[0].id;
    let other = world.folder("home/other-kit");
    let ask = async |text: &str, paths: &[&Path]| {
        let paths = paths.iter().map(|path| path.display().to_string()).collect();
        let wanted = Wanted { project: Some(project), paths, text: text.into() };
        let home = world.work.home_for(wanted).await.unwrap();
        assert_eq!(home.project, project);
        home.repo
    };
    assert_eq!(ask("Anything", &[]).await, repo);
    let linked = ask("Anything", &[&other]).await;
    assert_ne!(linked, repo);
    assert_eq!(ask("In other-kit, fix it", &[]).await, linked);
    assert_eq!(world.count("SELECT count(*) FROM repo").await, 2);
    let gone = Wanted { project: ProjectId::new(99), ..Wanted::default() };
    assert!(world.work.home_for(gone).await.unwrap_err().has_code("missing-project"));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_address_is_cloned_once_and_never_over_something() {
    let world = World::new().await;
    let home = world.home();
    let seed = world.folder("seed");
    let origin = world.path("origin.git");
    world.git(
        &world.path(""),
        &["clone", "--quiet", "--bare", seed.to_str().unwrap(), origin.to_str().unwrap()],
    );
    // So that the test needs no network.
    let to = origin.to_str().unwrap().replace('\\', "/");
    let config = world.path("gitconfig");
    let more = format!("[url \"{to}\"]\n\tinsteadOf = https://github.com/acme/tool\n");
    std::fs::write(&config, std::fs::read_to_string(&config).unwrap() + &more).unwrap();
    write(&home, "code/tool/mine.txt", "mine");

    let text = "See https://github.com/acme/tool/issues/7 and fix it";
    let (one, two) = tokio::join!(world.send_home(text), world.send_home(text));
    assert_eq!(one, two);
    let (project, _, path) = world.shown(one).await;
    assert_eq!((&*project, &path), ("tool-2", &home.join("code/tool-2")));
    assert!(path.join("a.txt").is_file());
    assert_eq!(std::fs::read_dir(home.join("code/tool")).unwrap().count(), 1);
    assert_eq!(world.send_home("git@github.com:acme/tool.git again").await, one);
    // Also in another project, and after its own was deleted.
    let (repo, _) = world.repo().await;
    let other = world.work.task_by_request(repo, "x").await;
    assert!(other.unwrap().is_none());
    world.work.delete_project(one.project).await.unwrap();
    let again = world.send_home(text).await;
    assert_eq!(world.shown(again).await.2, path);
    assert_eq!(std::fs::read_dir(home.join("code")).unwrap().count(), 2);

    let missing = Wanted { text: "https://github.com/acme/none".into(), ..Wanted::default() };
    let failed = tokio::time::timeout(LONG * 6, async {
        // An address nobody answers at, without leaving this computer.
        let more = "[url \"file:///no/such/folder\"]\n\tinsteadOf = https://github.com/acme/none\n";
        let text = std::fs::read_to_string(&config).unwrap() + more;
        std::fs::write(&config, text).unwrap();
        world.work.home_for(missing).await
    });
    failed.await.unwrap().unwrap_err();
    assert!(!home.join("code/none").exists(), "a failed clone leaves nothing");
}

#[tokio::test(flavor = "multi_thread")]
async fn many_repositories_are_listed_up_to_a_limit() {
    let world = World::new().await;
    let home = world.home();
    for n in 0..230 {
        let root = home.join(format!("group{}/r{n}", n % 7));
        write(&root, ".git/HEAD", "ref: refs/heads/main\n");
        std::fs::create_dir_all(root.join(".git/objects")).unwrap();
    }
    for n in 0..2_000 {
        std::fs::create_dir_all(home.join(format!("files/{}/{n}", n % 40))).unwrap();
    }
    let source = Source { path: world.folder("mine").display().to_string(), ..Source::default() };
    let new = NewProject { name: "mine".into(), appearance: <_>::default(), sources: vec![source] };
    world.work.create_project(new).await.unwrap();
    let began = Instant::now();
    let all = world.work.repositories(LONG).await.unwrap();
    println!("searched 2,000 folders and 230 repositories in {:?}", began.elapsed());
    assert!(!all.searching);
    assert_eq!(all.repositories.len(), 200);
    assert_eq!(all.repositories[0].name, "mine", "the only one that was used");
}

/// What a search finds on this computer, and how long it takes. Only reads:
/// `ELEVENEX_FIND_HOME=/home/me cargo test -p work real_home -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures; reads a real home folder"]
async fn a_real_home_folder() {
    let world = World::new().await;
    let home = PathBuf::from(std::env::var("ELEVENEX_FIND_HOME").unwrap());
    world.work.look_in(Places {
        histories: vec![
            History::Folders(home.join(".claude/projects")),
            History::Days(home.join(".codex/sessions")),
            History::Folders(home.join(".pi/agent/sessions")),
            History::Database(home.join(".local/share/opencode/opencode.db")),
            History::List(home.join(".gemini/projects.json")),
        ],
        home,
        is_remote: |path| path.to_string_lossy().starts_with(r"\\"),
    });
    let began = Instant::now();
    assert!(world.work.repositories(Duration::ZERO).await.unwrap().searching);
    println!("answered in {:?}", began.elapsed());
    let mut first = true;
    loop {
        let all = world.work.repositories(Duration::from_millis(5)).await.unwrap();
        if first && !all.repositories.is_empty() {
            println!("{} from histories in {:?}", all.repositories.len(), began.elapsed());
            first = false;
        }
        if !all.searching {
            println!("{} in all in {:?}", all.repositories.len(), began.elapsed());
            for one in all.repositories.iter().take(40) {
                println!(
                    "  {:<24} {:?} {}",
                    one.name,
                    one.used_at.map(base::Millis::iso),
                    one.path
                );
            }
            return;
        }
    }
}
