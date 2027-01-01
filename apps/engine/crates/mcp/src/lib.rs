//! The tools agents call, over the Model Context Protocol.
//!
//! [`Tools::handle`] takes one HTTP body and says what to send back. It keeps
//! no sessions: whoever calls it has already found out which conversation is
//! asking. Each tool calls the same services as the desktop does and adds what
//! only matters for agents: what they may do to others, short answers, and
//! requests that can be repeated.
//!
//! ```text
//!  body ─► rpc ─► tool ─► args (checked) ─► tools::* ─► work, session, term, …
//!                                                │
//!  Reply::Message  ◄── done within seconds ──────┤
//!  Reply::Stream   ◄── still waiting: progress, then the answer
//! ```

mod args;
mod instructions;
mod once;
mod rpc;
mod stream;
mod tool;
mod tools;

pub use instructions::{SHELL_GUIDANCE, guidance};
pub use rpc::Reply;
pub use stream::Stream;
pub use tool::{Answer, Effect, Info, Picture, ToolSet};
pub use tools::may_run;

use base::{Life, SessionId};
use harness::Harness;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// The largest body worth reading: an artefact file of 3 MiB as Base64.
pub const MOST_BYTES: usize = 5 << 20;

pub struct Options {
    pub life: Life,
    pub git: git::Git,
    pub work: work::Work,
    pub sessions: session::Sessions,
    pub chat: chat::Chat,
    pub reviews: review::Reviews,
    pub terminals: term::Terminals,
    pub artefacts: files::Artefacts,
    /// The same as given to `sessions`, in the same order.
    pub harnesses: Vec<Arc<dyn Harness>>,
    /// Tools of features that are not known here, such as the browser.
    pub more: Vec<Arc<dyn ToolSet>>,
}

/// Cheap to clone.
#[derive(Clone)]
pub struct Tools(Arc<Inner>);

struct Inner {
    engine: Arc<tools::Engine>,
    own: Vec<tool::Tool>,
    more: Vec<Arc<dyn ToolSet>>,
    known: FxHashMap<&'static str, (Effect, Place)>,
    /// Pre-encoded, so a connection reads just its role and no plan.
    list: Box<serde_json::value::RawValue>,
    lead_list: Box<serde_json::value::RawValue>,
    worker_list: Box<serde_json::value::RawValue>,
    /// Calls that can still be called off, by conversation and request id.
    running: Mutex<FxHashMap<(SessionId, String), CancellationToken>>,
}

/// Where a tool is, by position.
#[derive(Clone, Copy)]
enum Place {
    Own(usize),
    More(usize),
}
