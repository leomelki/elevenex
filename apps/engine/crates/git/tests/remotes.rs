#![allow(clippy::unwrap_used, clippy::expect_used)]
mod support;

use git::{Combine, Outcome, Progress};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use support::{SOON, Sandbox, read, short, turn, write};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAIN: &str = "refs/remotes/origin/main";

/// A stand-in for `ssh` that notes each connection, waits as long as a file
/// `hold` exists, and runs the server on this machine.
fn with_ssh() -> (Sandbox, tempfile::TempDir) {
    let tools = testkit::folder().unwrap();
    let folder = git::canonical(tools.path()).unwrap().to_str().unwrap().replace('\\', "/");
    let script = format!(
        "cd '{folder}'\necho connected >> log\nwhile [ -f hold ]; do sleep 0.05; done\nshift\ncd /\neval \"$1\"\n"
    );
    std::fs::write(tools.path().join("ssh.sh"), script).unwrap();
    let command = format!("sh '{folder}/ssh.sh'");
    let vars = [("GIT_SSH_COMMAND", command.as_str()), ("GIT_SSH_VARIANT", "simple")];
    (Sandbox::with(&vars, ""), tools)
}

fn connections(tools: &Path) -> usize {
    std::fs::read_to_string(tools.join("log")).unwrap_or_default().lines().count()
}

fn use_ssh(sandbox: &Sandbox, root: &Path, origin: &Path) {
    let mut path = origin.to_str().unwrap().replace('\\', "/");
    if !path.starts_with('/') {
        path.insert(0, '/');
    }
    sandbox.run(root, &["remote", "set-url", "origin", &format!("ssh://server{path}")]);
}

/// Commit in the seed repository and publish it.
fn publish(sandbox: &Sandbox, origin: &Path, name: &str, text: &str) -> git::Oid {
    let seed = sandbox.path("seed");
    write(&seed, name, text);
    let id = sandbox.commit_all(&seed, name);
    sandbox.run(&seed, &["push", "--quiet", "--force", origin.to_str().unwrap(), "main"]);
    id
}

#[tokio::test]
async fn callers_share_one_fetch_which_outlives_the_impatient() {
    let (sandbox, tools) = with_ssh();
    let (origin, root) = sandbox.cloned();
    sandbox.run(&root, &["worktree", "add", "--quiet", "-b", "x", "../linked"]);
    let published = publish(&sandbox, &origin, "new.txt", "x");
    use_ssh(&sandbox, &root, &origin);
    std::fs::write(tools.path().join("hold"), "").unwrap();
    let main = sandbox.git.open(&root).await.unwrap().repository;
    let linked = sandbox.git.open(sandbox.path("linked")).await.unwrap().repository;
    let before = main.find_ref(MAIN).await.unwrap();

    let impatient = main.fetch(MAIN, Duration::from_millis(1500)).await.unwrap_err();
    assert!(impatient.has_code("fetch-slow"), "{impatient:?}");
    let patient = tokio::spawn(async move { linked.fetch(MAIN, SOON).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    std::fs::remove_file(tools.path().join("hold")).unwrap();
    let fetched = patient.await.unwrap().unwrap();
    assert_eq!((fetched.before, fetched.after), (before, published));
    assert_eq!(connections(tools.path()), 1);
    assert!(!root.join(".git/FETCH_HEAD").exists());
    let saved = main.saved(MAIN).await.unwrap().unwrap();
    assert_eq!((saved.commit.id, saved.commit.subject.as_str()), (published, "new.txt"));
    assert!(saved.updated_at.unwrap() >= saved.commit.committed_at);
}

#[tokio::test]
async fn a_fetch_nobody_waits_for_stops() {
    let (sandbox, tools) = with_ssh();
    let (origin, root) = sandbox.cloned();
    let published = publish(&sandbox, &origin, "new.txt", "x");
    use_ssh(&sandbox, &root, &origin);
    std::fs::write(tools.path().join("hold"), "").unwrap();
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let fetching = tokio::spawn({
        let repository = repository.clone();
        async move { repository.fetch(MAIN, SOON).await }
    });
    while connections(tools.path()) == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    fetching.abort();
    assert!(fetching.await.is_err());
    // The next one starts its own and is not disturbed by the first.
    std::fs::remove_file(tools.path().join("hold")).unwrap();
    assert_eq!(repository.fetch(MAIN, SOON).await.unwrap().after, published);
    assert_eq!(connections(tools.path()), 2);
}

#[tokio::test]
async fn says_why_a_fetch_failed() {
    let sandbox = Sandbox::new();
    let (_, root) = sandbox.cloned();
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    let code = async |full: &str| {
        let error = repository.fetch(full, SOON).await.unwrap_err();
        (error.code_str().unwrap().to_owned(), error.message().to_owned())
    };
    let (missing, message) = code("refs/remotes/origin/nope").await;
    assert_eq!(missing, "missing-ref");
    assert_eq!(message, "Could not fetch origin/nope. It does not exist on the server.");
    assert_eq!(code("refs/remotes/other/main").await.0, "missing-remote");
    assert_eq!(
        repository.fetch_if_configured("refs/remotes/other/main", SOON).await.unwrap(),
        None
    );
    assert_eq!(code("refs/heads/main").await.0, "missing-remote");
    sandbox.run(&root, &["remote", "set-url", "origin", "http://127.0.0.1:1/x.git"]);
    assert_eq!(code(MAIN).await.0, "git-offline");

    // A server that wants a password. Nobody is asked for one.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let answer = "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            // Closing with the request unread would reset the connection.
            let _ = socket.read(&mut [0; 4096]).await;
            let _ = socket.write_all(answer.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });
    let url = format!("http://{address}/x.git");
    sandbox.run(&root, &["remote", "set-url", "origin", &url]);
    let started = std::time::Instant::now();
    assert_eq!(code(MAIN).await.0, "git-auth");
    assert!(started.elapsed() < Duration::from_secs(15));
}

#[tokio::test]
async fn fetches_a_remote_whose_name_has_a_slash() {
    let sandbox = Sandbox::new();
    let (origin, root) = sandbox.cloned();
    sandbox.run(&root, &["remote", "add", "team/main", origin.to_str().unwrap()]);
    let repository = sandbox.git.open(&root).await.unwrap().repository;
    assert_eq!(repository.remotes().await.unwrap(), ["origin", "team/main"]);
    let fetched = repository.fetch("refs/remotes/team/main/main", SOON).await.unwrap();
    assert_eq!(fetched.before, None);
    repository.fetch_remote("origin", SOON).await.unwrap();
    let unknown = repository.fetch_remote("--upload-pack=x", SOON).await.unwrap_err();
    assert!(unknown.has_code("missing-remote"));
}

#[tokio::test]
async fn pushes_and_follows_what_it_pushed() {
    let sandbox = Sandbox::new();
    let (origin, root) = sandbox.cloned();
    let worktree = sandbox.worktree(&root).await;
    assert!(worktree.push().await.unwrap().was_up_to_date);
    // Created from origin/main, which it must not push to.
    sandbox.run(&root, &["checkout", "--quiet", "-b", "feature/x", "origin/main"]);
    let id = sandbox.commit_all(&root, "x");
    let pushed = worktree.push().await.unwrap();
    assert_eq!((pushed.remote.as_str(), pushed.branch.as_str()), ("origin", "feature/x"));
    assert!(pushed.now_follows && !pushed.was_up_to_date);
    assert_eq!(sandbox.id(&origin, "refs/heads/feature/x"), id);
    let status = worktree.status().await.unwrap();
    assert_eq!(status.upstream.as_ref().unwrap().name, "origin/feature/x");
    sandbox.commit_all(&root, "y");
    assert!(!worktree.push().await.unwrap().now_follows);

    // Somebody else pushed.
    sandbox.run(&root, &["checkout", "--quiet", "main"]);
    sandbox.commit_all(&root, "ours");
    let theirs = publish(&sandbox, &origin, "theirs.txt", "x");
    let behind = worktree.push().await.unwrap_err();
    assert!(behind.has_code("push-behind"), "{behind:?}");
    assert_eq!(sandbox.id(&origin, "refs/heads/main"), theirs);

    sandbox.run(&root, &["checkout", "--quiet", "feature/x"]);
    sandbox.commit_all(&root, "z");
    let hook = |path: PathBuf, text: &str| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, text).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    };
    hook(root.join(".git/hooks/pre-push"), "#!/bin/sh\necho tests failed >&2\nexit 1\n");
    let stopped = worktree.push().await.unwrap_err();
    assert!(stopped.has_code("hook-rejected"), "{stopped:?}");
    assert!(stopped.message().contains("tests failed"));
    std::fs::remove_file(root.join(".git/hooks/pre-push")).unwrap();
    // A goal pushes the commit it accepted, which Git reports in other words.
    let pinned = async || {
        let tip = sandbox.id(&root, "HEAD");
        worktree.push_candidate("feature/x", tip, "origin").await
    };
    assert!(!pinned().await.unwrap().was_up_to_date);
    assert!(pinned().await.unwrap().was_up_to_date);
    sandbox.commit_all(&root, "more");
    let long = format!("#!/bin/sh\necho closed for today\necho {}\nexit 1\n", "why ".repeat(200));
    hook(origin.join("hooks/pre-receive"), &long);
    for refused in [worktree.push().await.unwrap_err(), pinned().await.unwrap_err()] {
        assert!(refused.has_code("push-rejected"), "{refused:?}");
        let said = refused.message();
        let begins = "“feature/x” was not pushed. The server refused it (pre-receive hook declined): closed for today why";
        assert!(said.starts_with(begins) && said.ends_with('…'), "{said}");
        assert!(said.len() < 450 && !said.contains('\n'), "{said}");
    }
    hook(root.join(".git/hooks/pre-push"), "#!/bin/sh\necho tests failed >&2\nexit 1\n");
    let stopped = pinned().await.unwrap_err();
    assert!(stopped.has_code("hook-rejected"), "{stopped:?}");
    std::fs::remove_file(root.join(".git/hooks/pre-push")).unwrap();

    sandbox.run(&root, &["checkout", "--quiet", "--detach"]);
    assert!(worktree.push().await.unwrap_err().has_code("detached"));
    let lonely = sandbox.repo("lonely");
    let error = sandbox.worktree(&lonely).await.push().await.unwrap_err();
    assert!(error.has_code("missing-remote"));
}

#[tokio::test]
async fn syncs_the_way_the_user_configured() {
    for (settings, combine, expected) in [
        ("", Combine::AsConfigured, None),
        ("", Combine::Merge, Some(Outcome::Merged)),
        ("", Combine::Rebase, Some(Outcome::Rebased)),
        ("[pull]\n\trebase = false\n", Combine::AsConfigured, Some(Outcome::Merged)),
        ("[pull]\n\trebase = true\n", Combine::AsConfigured, Some(Outcome::Rebased)),
        ("[pull]\n\trebase = false\n\tff = only\n", Combine::AsConfigured, None),
        (
            "[pull]\n\trebase = false\n[branch \"main\"]\n\trebase = merges\n",
            Combine::AsConfigured,
            Some(Outcome::Rebased),
        ),
    ] {
        let sandbox = Sandbox::with(&[], settings);
        let (origin, root) = sandbox.cloned();
        let worktree = sandbox.worktree(&root).await;
        let held = turn(worktree.repository()).await;
        let same = worktree.integrate(&held, combine).await.unwrap();
        assert_eq!(same.outcome, Outcome::AlreadyUpToDate);
        let first = publish(&sandbox, &origin, "theirs.txt", "1\n");
        // Work in progress elsewhere is no obstacle.
        write(&root, "dir/b.txt", "unfinished\n");
        assert_eq!(worktree.fetch_upstream(SOON).await.unwrap(), first);
        let forward = worktree.integrate(&held, combine).await.unwrap();
        assert_eq!((forward.outcome, forward.after), (Outcome::FastForwarded, first));
        assert_eq!(short(&worktree.status().await.unwrap()), [".M dir/b.txt"]);

        write(&root, "ours.txt", "x");
        let ours = sandbox.commit_all(&root, "ours");
        let second = publish(&sandbox, &origin, "theirs.txt", "2\n");
        worktree.fetch_upstream(SOON).await.unwrap();
        let outcome = worktree.integrate(&held, combine).await;
        let Some(expected) = expected else {
            assert!(outcome.unwrap_err().has_code("diverged"), "{settings:?}");
            assert_eq!(worktree.head().await.unwrap().commit, Some(ours));
            continue;
        };
        let synced = outcome.unwrap();
        assert_eq!((synced.outcome, synced.before), (expected, ours), "{settings:?}");
        assert_eq!(read(&root, "theirs.txt"), "2\n");
        assert_eq!(read(&root, "ours.txt"), "x");
        let parents = worktree.repository().commit(synced.after).await.unwrap().unwrap().parents;
        let merged = expected == Outcome::Merged;
        assert_eq!(parents, if merged { vec![ours, second] } else { vec![second] });
    }
}

#[tokio::test]
async fn a_conflicting_sync_changes_nothing() {
    for combine in [Combine::Merge, Combine::Rebase] {
        let sandbox = Sandbox::new();
        let (origin, root) = sandbox.cloned();
        write(&root, "a.txt", "ours\n");
        let ours = sandbox.commit_all(&root, "ours");
        publish(&sandbox, &origin, "a.txt", "theirs\n");
        let worktree = sandbox.worktree(&root).await;
        worktree.fetch_upstream(SOON).await.unwrap();
        let held = turn(worktree.repository()).await;
        let error = worktree.integrate(&held, combine).await.unwrap_err();
        assert!(error.has_code("sync-conflict"), "{error:?}");
        assert!(error.message().contains("a.txt"), "{error}");
        let status = worktree.status().await.unwrap();
        assert_eq!((status.head.commit, status.operation), (Some(ours), None));
        assert!(status.is_clean() && status.head.branch.as_deref() == Some("main"));

        // Uncommitted changes in the way are named before anything starts.
        write(&root, "a.txt", "unfinished\n");
        let error = worktree.integrate(&held, combine).await.unwrap_err();
        assert!(error.has_code("local-changes"), "{error:?}");
        assert_eq!(read(&root, "a.txt"), "unfinished\n");
        assert_eq!(worktree.operation().await.unwrap(), None);
    }
    let sandbox = Sandbox::new();
    let worktree = sandbox.worktree(&sandbox.repo("alone")).await;
    assert!(worktree.fetch_upstream(SOON).await.unwrap_err().has_code("no-upstream"));
}

#[tokio::test]
async fn tells_a_rebase_from_new_work() {
    let sandbox = Sandbox::with(&[], "[pull]\n\trebase = true\n");
    let (origin, root) = sandbox.cloned();
    write(&root, "ours.txt", "x");
    let ours = sandbox.commit_all(&root, "ours");
    publish(&sandbox, &origin, "theirs.txt", "x");
    let worktree = sandbox.worktree(&root).await;
    worktree.fetch_upstream(SOON).await.unwrap();
    let held = turn(worktree.repository()).await;
    let after = worktree.integrate(&held, Combine::AsConfigured).await.unwrap().after;
    let more = sandbox.commit_all(&root, "more");
    let moves = worktree.moves_since(ours).await.unwrap().unwrap();
    assert!(moves.iter().any(|step| step.action.starts_with("rebase (start)")), "{moves:?}");
    let finish = moves.iter().find(|step| step.action.starts_with("rebase (finish)")).unwrap();
    assert_eq!(finish.to, after);
    assert_eq!(moves.last().unwrap().to, more);
    assert_eq!(worktree.moves_since(more).await.unwrap().unwrap(), []);
    let unknown = "12".repeat(20).parse().unwrap();
    assert_eq!(worktree.moves_since(unknown).await.unwrap(), None);
}

#[tokio::test]
async fn cancelling_a_clone_never_deletes_files_created_at_the_destination() {
    let (sandbox, tools) = with_ssh();
    let (origin, _) = sandbox.cloned();
    let path = origin.to_str().unwrap().replace('\\', "/");
    let url = format!("ssh://server/{}", path.trim_start_matches('/'));
    let target = sandbox.path("destination");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(tools.path().join("hold"), "").unwrap();
    let connected = async {
        while connections(tools.path()) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        write(&target, "notes", "mine");
    };
    tokio::select! {
        result = sandbox.git.clone_repository(&url, &target, None) => panic!("{result:?}"),
        result = tokio::time::timeout(SOON, connected) => result.unwrap(),
    }
    assert!(sandbox.life.close(SOON).await);
    assert_eq!(read(&target, "notes"), "mine");
}

#[tokio::test]
async fn clones_with_progress_and_cleans_up_when_cancelled() {
    let (sandbox, tools) = with_ssh();
    let (origin, _) = sandbox.cloned();
    let url = {
        let path = origin.to_str().unwrap().replace('\\', "/");
        format!("ssh://server/{}", path.trim_start_matches('/'))
    };
    let target = sandbox.path("fresh/clone here");
    let (progress, seen) = tokio::sync::watch::channel(Progress::default());
    let opened = sandbox.git.clone_repository(&url, &target, Some(progress)).await.unwrap();
    assert_eq!(opened.worktree.unwrap().root(), target);
    assert!(!seen.borrow().phase.is_empty());
    let taken = sandbox.git.clone_repository(&url, &target, None).await.unwrap_err();
    assert!(taken.has_code("path-exists"));

    std::fs::write(tools.path().join("hold"), "").unwrap();
    let second = sandbox.path("fresh/second");
    let cloning = sandbox.git.clone_repository(&url, &second, None);
    assert!(tokio::time::timeout(Duration::from_secs(1), cloning).await.is_err());
    assert!(sandbox.life.close(SOON).await);
    assert!(!second.exists());
    let error = sandbox.git.clone_repository("ext::sh -c id", &second, None).await.unwrap_err();
    assert!(error.has_code("invalid-url"));
}
