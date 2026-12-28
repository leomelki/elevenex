//! Vocabulary shared by every crate: ids, errors, events, time and the few
//! concurrency tools the engine is built from. Nothing here does I/O.

mod bus;
mod cache;
mod error;
mod flight;
mod id;
mod life;
mod random;
mod resource;
mod text;
mod time;

pub use bus::{Bus, Change, Feed, Topic};
pub use cache::Weighted;
pub use error::{Context, Error, Kind, Result};
pub use flight::Flight;
pub use id::{ProjectId, RepoId, SessionId, TaskId, WorktreeId};
pub use life::Life;
pub use random::{hex_token, uuid};
pub use resource::{ResourceKind, TaskResource};
pub use text::{Clipped, clip, clip_utf16, digest_hex, utf16_len};
pub use time::Millis;
