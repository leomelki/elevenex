//! The tools over real services: `cargo test -p mcp --test tools`.

// A test that cannot go on should stop there.
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod cards;
mod delegating;
mod fake;
mod inbox;
mod protocol;
mod tasks;
mod terminals;
mod world;
mod writing;
