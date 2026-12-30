//! The table of everything the engine answers.

use super::{Answer, Principal, clients::Role};
use crate::app::App;
use base::{Error, ProjectId, Result, SessionId, TaskId};
use bytes::Bytes;
use http::{Method, request::Parts};
use serde::de::DeserializeOwned;
use std::{pin::Pin, sync::Arc, time::Duration};
use tokio::sync::OwnedSemaphorePermit;
use tokio_util::sync::CancellationToken;

type Running = Pin<Box<dyn Future<Output = Result<Answer>> + Send>>;
type Handler = Box<dyn Fn(Arc<App>, Call) -> Running + Send + Sync>;

/// Who may use a route.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Anybody who can connect.
    Public,
    /// The desktop's main process.
    Native,
    /// Also a window with the whole workspace.
    Workspace,
    /// Also a window that shows only the changes of the route's task.
    Review,
    /// The agent of a conversation.
    Agent,
}

/// What a route accepts as its body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Body {
    None,
    Json(usize),
}

/// How long an answer may take.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Within {
    Seconds(u64),
    /// It is a stream, or waits for something to happen, and ends with its reader.
    Open,
}

impl Within {
    pub fn limit(self) -> Option<Duration> {
        match self {
            Self::Seconds(seconds) => Some(Duration::from_secs(seconds)),
            Self::Open => None,
        }
    }
}

pub struct Route {
    pub method: Method,
    path: &'static str,
    pub access: Access,
    pub body: Body,
    pub within: Within,
    run: Handler,
}

const KIB: usize = 1024;

impl Route {
    fn new<F, W>(method: Method, path: &'static str, access: Access, body: Body, run: F) -> Self
    where
        F: Fn(Arc<App>, Call) -> W + Send + Sync + 'static,
        W: Future<Output = Result<Answer>> + Send + 'static,
    {
        let run: Handler = Box::new(move |app, call| Box::pin(run(app, call)));
        Self { method, path, access, body, within: Within::Seconds(30), run }
    }
    pub fn get<F, W>(path: &'static str, access: Access, run: F) -> Self
    where
        F: Fn(Arc<App>, Call) -> W + Send + Sync + 'static,
        W: Future<Output = Result<Answer>> + Send + 'static,
    {
        Self::new(Method::GET, path, access, Body::None, run)
    }
    pub fn post<F, W>(path: &'static str, access: Access, run: F) -> Self
    where
        F: Fn(Arc<App>, Call) -> W + Send + Sync + 'static,
        W: Future<Output = Result<Answer>> + Send + 'static,
    {
        Self::new(Method::POST, path, access, Body::Json(256 * KIB), run)
    }
    pub fn patch<F, W>(path: &'static str, access: Access, run: F) -> Self
    where
        F: Fn(Arc<App>, Call) -> W + Send + Sync + 'static,
        W: Future<Output = Result<Answer>> + Send + 'static,
    {
        Self::new(Method::PATCH, path, access, Body::Json(256 * KIB), run)
    }
    pub fn delete<F, W>(path: &'static str, access: Access, run: F) -> Self
    where
        F: Fn(Arc<App>, Call) -> W + Send + Sync + 'static,
        W: Future<Output = Result<Answer>> + Send + 'static,
    {
        Self::new(Method::DELETE, path, access, Body::None, run)
    }
    pub fn takes(self, body: Body) -> Self {
        Self { body, ..self }
    }
    pub fn within(self, within: Within) -> Self {
        Self { within, ..self }
    }

    pub fn call(&self, app: Arc<App>, call: Call) -> Running {
        (self.run)(app, call)
    }

    pub fn allows(&self, who: &Principal, params: &Params) -> bool {
        match (self.access, who) {
            (Access::Public, _)
            | (Access::Native | Access::Workspace | Access::Review, Principal::Native)
            | (Access::Agent, Principal::Agent(_)) => true,
            (Access::Workspace | Access::Review, Principal::Client(client)) => match client.role {
                Role::Workspace => true,
                Role::Review(task) => self.access == Access::Review && params.task == Some(task),
            },
            _ => false,
        }
    }

    /// Whether windows have this route at all.
    pub fn is_for_clients(&self) -> bool {
        matches!(self.access, Access::Public | Access::Workspace | Access::Review)
            && self.path.starts_with("/api/")
    }

    /// A path this route answers, for task 7.
    #[cfg(test)]
    pub fn example(&self) -> String {
        let names = [
            ("{project}", "3"),
            ("{task}", "7"),
            ("{session}", "9"),
            ("{name}", "a-1"),
            ("{rest}", "x/y"),
        ];
        names.iter().fold(self.path.to_owned(), |path, (name, value)| path.replace(name, value))
    }

    fn read(&self, path: &str) -> Option<Params> {
        let (mut wanted, mut given) = (self.path.split('/'), path.split('/'));
        let mut params = Params::default();
        loop {
            match (wanted.next(), given.next()) {
                (None, None) => return Some(params),
                (Some("{rest}"), Some(_)) => return Some(params),
                (Some(wanted), Some(given)) => params.take(wanted, given)?,
                _ => return None,
            }
        }
    }
}

/// What the variable parts of a path said.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Params {
    project: Option<ProjectId>,
    task: Option<TaskId>,
    session: Option<SessionId>,
    name: Option<String>,
}

impl Params {
    fn take(&mut self, wanted: &str, given: &str) -> Option<()> {
        match wanted {
            "{project}" => self.project = Some(given.parse().ok()?),
            "{task}" => self.task = Some(given.parse().ok()?),
            "{session}" => self.session = Some(given.parse().ok()?),
            "{name}" => self.name = Some(name(given)?),
            _ => return (wanted == given).then_some(()),
        }
        Some(())
    }
}

/// An id that is not a number. Nothing that means something in a path or has
/// to be decoded first.
fn name(text: &str) -> Option<String> {
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    let fits = (1..=128).contains(&text.len()) && text.bytes().all(plain);
    (fits && !text.starts_with('.')).then(|| text.to_owned())
}

pub struct Table(Vec<Route>);

impl Table {
    pub fn new(routes: Vec<Route>) -> Self {
        Self(routes)
    }
    /// The path is compared as it was sent. Decoding or tidying it first could
    /// authorize one route and run another.
    pub fn find(&self, method: &Method, path: &str) -> Option<(&Route, Params)> {
        let mut routes = self.0.iter().filter(|route| route.method == *method);
        routes.find_map(|route| Some((route, route.read(path)?)))
    }
    #[cfg(test)]
    pub fn routes(&self) -> &[Route] {
        &self.0
    }
}

/// A request that may be answered.
pub struct Call {
    pub who: Principal,
    pub params: Params,
    /// Without credentials: they have done their work.
    pub parts: Parts,
    pub body: Bytes,
    /// The answer may be compressed.
    pub gzip: bool,
    /// Cancelled when the credential ends or the engine closes. For streams;
    /// everything else is ended from outside.
    pub over: CancellationToken,
    /// The place among requests at once. A stream takes it along.
    #[expect(dead_code, reason = "given back when the call is dropped")]
    pub permit: OwnedSemaphorePermit,
}

impl Call {
    pub fn project(&self) -> Result<ProjectId> {
        self.params.project.ok_or_else(incomplete)
    }
    pub fn task(&self) -> Result<TaskId> {
        self.params.task.ok_or_else(incomplete)
    }
    pub fn session(&self) -> Result<SessionId> {
        self.params.session.ok_or_else(incomplete)
    }
    pub fn name(&self) -> Result<&str> {
        self.params.name.as_deref().ok_or_else(incomplete)
    }

    /// Fields nobody knows are ignored: the desktop may be newer.
    pub fn query<T: DeserializeOwned>(&self) -> Result<T> {
        axum::extract::Query::try_from_uri(&self.parts.uri)
            .map(|axum::extract::Query(value)| value)
            .map_err(|error| Error::invalid("Invalid request.").source_error(error))
    }

    /// An absent body reads like an empty object.
    pub fn json<T: DeserializeOwned>(&self) -> Result<T> {
        let body: &[u8] = if self.body.is_empty() { b"{}" } else { &self.body };
        serde_json::from_slice(body)
            .map_err(|error| Error::invalid("Invalid request.").source_error(error))
    }

    pub fn header(&self, name: &str) -> Option<&str> {
        self.parts.headers.get(name)?.to_str().ok()
    }
}

fn incomplete() -> Error {
    Error::internal("This route is incomplete.")
}
