//! From a request on the wire to one call of a handler, and back.
//!
//! [`entry`] is the only way in. It finds out who is asking, looks the route up
//! in one table that also says who may use it, and refuses everything else, so
//! a handler never has to ask whether it should have been called.

pub mod clients;
pub mod entry;
pub mod principal;
pub mod reply;
pub mod route;
pub mod sse;

pub use principal::{Principal, Way};
pub use reply::Answer;
pub use route::{Access, Body, Call, Route, Table, Within};
