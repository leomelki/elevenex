//! Child processes.
//!
//! A [`Child`] owns its whole process tree: dropping it ends the process and
//! everything the process started. Output is always bounded.

mod child;
mod environment;
mod lines;
mod run;
mod tree;

pub use child::{Child, Exit, Spec, StderrTail};
pub use environment::{Environment, Environments};
pub use lines::{Lines, write_json_line};
pub use run::{Output, run, run_with_input};
pub use tree::adopt_engine;
