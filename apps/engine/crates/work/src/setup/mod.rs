//! Getting a task from a request to a checkout it can work in.

mod accept;
mod managed;
mod occupy;
mod plan;
mod prepare;
mod recover;
mod retry;
mod start;

pub use accept::NewTask;
pub(crate) use plan::Plan;
pub(crate) use prepare::Halt;
pub use retry::{Recovery, Retry};
pub use start::StartWith;
pub(crate) use start::{LONGEST_BRANCH, REMOTES, Setup, Start, full_name};
