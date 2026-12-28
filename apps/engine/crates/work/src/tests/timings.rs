//! How long people wait, in a repository of your choice:
//! `ELEVENEX_WORK_REPO=/path cargo test --release -p work timings -- --ignored --nocapture`

use super::world::{World, new_task, write};
use std::{path::Path, time::Instant};

#[tokio::test]
#[ignore = "measures; needs a repository"]
async fn timings() {
    let source = std::env::var("ELEVENEX_WORK_REPO").unwrap();
    let world = World::new().await;
    let root = world.path("repo");
    let here = world.path("");
    world.git(&here, &["clone", "--quiet", &source, root.to_str().unwrap()]);
    let files = world.git(&root, &["ls-files"]).lines().count();
    let repo = world.link("bench", Path::new(&root)).await;
    println!("{files} files");
    for round in ["new folder", "reused folder", "reused folder"] {
        let started = Instant::now();
        let task = world.work.create_task(new_task(repo, round)).await.unwrap();
        let accepted = started.elapsed();
        let mut feed = world.bus.subscribe();
        let mut step = task.setup_step;
        while step.is_some() {
            feed.next().await;
            let now = world.work.task(task.id).await.unwrap().setup_step;
            if now != step {
                println!("  {step:?} until {:?}", started.elapsed());
            }
            step = now;
        }
        world.ready(task.id).await;
        println!("{round}: accepted {accepted:?}, ready {:?}", started.elapsed());
        let folder = world.root(task.id).await;
        write(&folder, "README.md", "x");
        let asked = Instant::now();
        world.place(task.id).await;
        let place = asked.elapsed();
        let asked = Instant::now();
        world.work.git_summary(task.id).await.unwrap();
        let scan = asked.elapsed();
        let _follow = world.work.follow(task.id).await;
        // The second time knows the upstream, the third time costs nothing.
        world.work.git_summary(task.id).await.unwrap();
        world.work.git_summary(task.id).await.unwrap();
        let asked = Instant::now();
        world.work.git_summary(task.id).await.unwrap();
        println!("  checkout {place:?}, summary {scan:?}, unchanged {:?}", asked.elapsed());
        world.git(&folder, &["checkout", "--quiet", "."]);
        let asked = Instant::now();
        world.finish(task.id).await;
        println!("  closed {:?}", asked.elapsed());
    }
}
