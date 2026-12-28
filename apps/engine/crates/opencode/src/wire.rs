//! The CLI chooses the protocol at startup. Keep routing here so each version
//! can implement requests as ordinary async functions.

use crate::{
    http::{EventStream, Failure, Http, Reply, encode},
    model::*,
    rules::Rule,
    v1::V1,
    v2::V2,
};
use base::{Error, Result};
use harness::{Answer, Command, Mcp};
use http::Method;
use rustc_hash::FxHashSet;
use serde::Deserialize;
use serde_json::json;

pub enum Wire {
    V1(V1),
    V2(V2),
}

// Each request goes to exactly one server. Both implementations have the
// same signature, even where they use different routes and response types.
macro_rules! requests {
    ($( $(#[$doc:meta])* fn $name:ident($($arg:ident: $ty:ty),*) -> $reply:ty; )*) => {
        $(
            $(#[$doc])*
            pub async fn $name(&self, $($arg: $ty),*) -> Reply<$reply> {
                match self {
                    Self::V1(server) => server.$name($($arg),*).await,
                    Self::V2(server) => server.$name($($arg),*).await,
                }
            }
        )*
    };
}

impl Wire {
    requests! {
        fn create(directory: &str, title: &str, rules: &[Rule]) -> Id;
        fn session(id: &str) -> Session;
        fn children(id: &str) -> Vec<Session>;
        /// Continue the session in another directory.
        fn relocate(id: &str, directory: &str) -> ();
        /// Copy the messages before `before`, or all of them.
        fn fork(id: &str, before: Option<&str>) -> Id;
        /// Make these the only rules in force on top of the agent's own.
        fn permit(id: &str, directory: &str, plan: bool, rules: &[Rule]) -> ();
        fn instruct(id: &str, text: &str) -> ();
        fn dispatch(dispatch: &Dispatch) -> Taken;
        fn can_background(directory: &str) -> bool;
        fn active(directory: &str) -> FxHashSet<Id>;
        fn page(id: &str, before: Option<&str>, limit: usize) -> Page;
        fn message(session: &str, id: &str) -> Message;
        fn opening(session: &Session) -> Option<Message>;
        fn requests(directory: &str) -> Vec<(Id, Request)>;
        fn permission(session: &str, directory: &str, id: &str, verdict: Verdict, reason: Option<&str>) -> ();
        /// `None` dismisses the form.
        fn answer(session: &str, directory: &str, id: &str, fields: &[Field], answers: Option<&[Answer]>) -> ();
        fn models(directory: &str) -> Models;
        fn commands(directory: &str) -> Vec<Command>;
        fn tool_servers(directory: &str) -> Vec<String>;
        /// Connect our tools for one conversation, or disconnect them.
        fn attach(directory: &str, name: &str, mcp: Option<&Mcp>) -> ();
        /// Drop watchers, tool servers and caches for a directory.
        fn release(directory: &str) -> ();
    }

    /// Ask the server for its version. Asking the program would start it twice.
    pub async fn identify(http: Http) -> Result<Self> {
        #[derive(Deserialize)]
        struct Version {
            version: String,
        }
        // V2 answers unknown paths with a web page, which is not a version.
        if http.get::<Version>("/global/health").await.is_ok() {
            return Ok(Self::V1(V1(http)));
        }
        match http.get::<Version>("/api/info").await {
            Ok(Version { version }) if !version.starts_with("1.") => Ok(Self::V2(V2(http))),
            Ok(_) | Err(Failure::Refused { .. } | Failure::Lost(_)) => Err(Error::unavailable(
                "This version of OpenCode is not supported. Update it to 1.18 or later.",
            )
            .code("unsupported-version")),
            Err(Failure::Unsent(error)) => Err(error),
        }
    }

    pub async fn events(&self) -> Result<EventStream> {
        let mut events = match self {
            Self::V1(server) => server.0.events("/global/event").await?,
            Self::V2(server) => server.0.events("/api/event").await?,
        };
        // The first event says that nothing after it will be missed.
        events.next().await?;
        Ok(events)
    }

    pub fn decode(&self, event: &[u8]) -> base::Result<Signal> {
        match self {
            Self::V1(server) => server.decode(event),
            Self::V2(server) => server.decode(event),
        }
    }
    pub fn action(&self, command: Command, arguments: String) -> Action {
        match self {
            Self::V2(_) if command.kind == "skill" => Action::Skill(command.name),
            _ => Action::Command { name: command.name, arguments },
        }
    }
    /// A prompt leaves V2's inbox when it becomes a message. Check in that order.
    pub async fn has_prompt(&self, session: &str, id: &str) -> Reply<bool> {
        if let Self::V2(server) = self
            && server.in_inbox(session, id).await?
        {
            return Ok(true);
        }
        match self.message(session, id).await {
            Ok(_) => Ok(true),
            Err(failure) if failure.is_missing() => Ok(false),
            Err(failure) => Err(failure),
        }
    }

    fn route(&self, id: &str) -> (&Http, String) {
        match self {
            Self::V1(server) => (&server.0, format!("/session/{}", encode(id))),
            Self::V2(server) => (&server.0, format!("/api/session/{}", encode(id))),
        }
    }
    pub async fn rename(&self, id: &str, title: &str) -> Reply<()> {
        let (http, path) = self.route(id);
        http.send(Method::PATCH, &path, &json!({ "title": title })).await
    }
    pub async fn remove(&self, id: &str) -> Reply<()> {
        let (http, path) = self.route(id);
        http.delete(&path).await
    }
    pub async fn abort(&self, id: &str) -> Reply<()> {
        let (http, path) = match self {
            Self::V1(server) => (&server.0, format!("/session/{}/abort", encode(id))),
            Self::V2(server) => (&server.0, format!("/api/session/{}/interrupt", encode(id))),
        };
        http.send(Method::POST, &path, &json!({})).await
    }
    pub async fn background(&self, id: &str) -> Reply<()> {
        let (http, prefix) = match self {
            Self::V1(server) => (&server.0, "/experimental"),
            Self::V2(server) => (&server.0, "/api"),
        };
        let path = format!("{prefix}/session/{}/background", encode(id));
        http.send(Method::POST, &path, &json!({})).await
    }
}
