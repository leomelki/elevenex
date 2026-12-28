//! Conversations read through the public interface, with a scripted agent.
#![allow(clippy::unwrap_used, clippy::expect_used, reason = "a test fails by panicking")]

mod bench;
mod commands;
mod contract;
mod fake;
mod reader;
mod storm;
mod stream;
mod world;
