//! How long it takes until a real, large checkout is watched. Nothing in it is changed.
//! `ELEVENEX_LARGE_REPO=/path cargo test -p files --release --test existing -- --ignored --nocapture`
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "tests")]
mod support;

use base::Life;
use files::{Depth, Root, Watches};
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use support::Git;

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a large repository"]
async fn watching_a_large_checkout() {
    let Some(root) = std::env::var_os("ELEVENEX_LARGE_REPO") else { return };
    let (life, git) = (Life::new(), Arc::new(Git::default()));
    let watches = Watches::new(&life, git.clone());
    let root = Root::open(root).await.unwrap();
    let started = Instant::now();
    let watching = watches.watch(&root, Depth::Checkout).await.unwrap();
    println!(
        "watched after {:?} with {} questions (partial: {})",
        started.elapsed(),
        git.questions.load(Ordering::Relaxed),
        watching.is_partial()
    );
    let started = Instant::now();
    drop(watching);
    life.close(Duration::from_secs(60)).await;
    println!("let go after {:?}", started.elapsed());
}
