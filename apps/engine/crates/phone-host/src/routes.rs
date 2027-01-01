//! Match the wire spelling, before any URL normalization. Portable paths go
//! through the engine's client table. Native paths each have their own codec.
use super::{validate::*, *};
use http::Uri;
use std::collections::HashSet;

pub fn address(uri: &Uri) -> Result<()> {
    let path = uri.path();
    check(
        uri.authority().is_none()
            && uri.scheme().is_none()
            && path.starts_with('/')
            && path.len() <= 4096
            && !path.contains("//")
            && !path.split('/').any(|p| matches!(p, "." | ".."))
            && path.bytes().all(|b| b.is_ascii_alphanumeric() || b"/_-.".contains(&b)),
    )?;
    if let Some(q) = uri.query() {
        check(!q.is_empty() && q.len() + path.len() < 65536)?;
        for (i, c) in q.bytes().enumerate() {
            check(
                c.is_ascii_graphic()
                    && !matches!(c, b'#' | b'\\')
                    && (c != b'%'
                        || q.as_bytes()
                            .get(i + 1..i + 3)
                            .is_some_and(|p| p.iter().all(u8::is_ascii_hexdigit))),
            )?;
        }
    }
    Ok(())
}
pub fn query<'a>(q: Option<&'a str>, fields: &str) -> Result<Vec<(&'a str, &'a str)>> {
    let mut seen = HashSet::new();
    let mut pairs = Vec::new();
    if let Some(q) = q {
        for pair in q.split('&') {
            let (k, v) = pair.split_once('=').ok_or(Invalid)?;
            check(fields.split_ascii_whitespace().any(|name| name == k) && seen.insert(k))?;
            pairs.push((k, v));
        }
    }
    Ok(pairs)
}
fn position(q: Option<&str>, key: &str, min: u64) -> Result<Option<u64>> {
    query(q, key)?.first().map(|(_, s)| decimal(s, min)).transpose()
}

pub fn portable(method: &str, path: &str, q: Option<&str>) -> Result<bool> {
    if path == "api/info" {
        return Ok(method == "GET" && q.is_none());
    }
    let Some(rest) = path.strip_prefix("api/desktop-workspace/") else { return Ok(false) };
    let mut prev = "";
    let mut parts = Vec::new();
    for p in rest.split('/') {
        parts.push(
            if matches!(prev, "projects" | "tasks" | "sessions" | "leads")
                && p.bytes().all(|b| b.is_ascii_digit())
            {
                decimal(p, 1)?;
                ":id"
            } else if prev == "delivery" {
                check(
                    validate::uuid(p)
                        && p.as_bytes()[14] == b'4'
                        && b"89ab".contains(&p.as_bytes()[19]),
                )?;
                ":delivery"
            } else {
                p
            },
        );
        prev = p;
    }
    let route = parts.join("/");
    let session = route.strip_prefix("tasks/:id/sessions/:id/");
    let route = session.unwrap_or(&route);
    // Session suffixes are only valid under the full resource hierarchy.
    if (route == "chat"
        || route.starts_with("chat/")
        || matches!(route, "parent" | "archive" | "restore" | "delete"))
        != session.is_some()
    {
        return Err(Forbidden);
    }
    if method == "POST" {
        return Ok(q.is_none()
            && matches!(
                route,
                "projects"
                    | "projects/:id/repositories"
                    | "projects/:id/archive"
                    | "projects/:id/restore"
                    | "projects/:id/delete"
                    | "tasks"
                    | "tasks/:id/finish"
                    | "tasks/:id/keep-open"
                    | "tasks/:id/retry"
                    | "tasks/:id/reopen"
                    | "tasks/:id/git"
                    | "tasks/:id/commit-preview"
                    | "leads"
                    | "sessions"
                    | "parent"
                    | "archive"
                    | "restore"
                    | "delete"
                    | "chat"
                    | "chat/attachments"
            ));
    }
    if method == "PATCH" {
        return Ok(q.is_none() && matches!(route, "projects/:id" | "tasks/:id" | "tasks/:id/stage"));
    }
    if method != "GET" {
        return Ok(false);
    }
    let fields = match route {
        "projects" => "limit cursor project",
        "projects/:id"
        | "tasks/:id"
        | "tasks/:id/close-preview"
        | "tasks/:id/git"
        | "leads/:id"
        | "chat/delivery/:delivery" => "",
        "projects/name-availability" => "name",
        "tasks" => "limit cursor projectId state task session",
        "task-search" => "query projectId state",
        "threads" => "view query limit cursor ids",
        "task-requests" => "repoId requestId",
        "tasks/:id/sessions" => "limit cursor view parent",
        "events" => "task",
        "branches" => "repoId query limit includeRemote",
        "folders" => "query limit",
        "leads" => "before task project keep",
        "tasks/:id/review/files" => "comparison offset revision query exact",
        "tasks/:id/review/file" => {
            "comparison offset revision path fileRevision forceFileLoad edge skip count"
        }
        "chat" => "before following known",
        "chat/events" => "known",
        "chat/turn-work" => "turnId revision offset",
        "chat/tool-details" => "itemId revision turnId resultId resultRevision",
        "chat/agent" => "agentId before",
        "chat/catalog" => "provider refresh",
        "chat/slash" => "provider",
        "chat/prompt-edit" => "itemId",
        "chat/content" => "itemId part offset revision total",
        "chat/media" => "itemId mediaId",
        "chat/changes" => "turnId offset lineOffset path query source revision",
        _ => return Ok(false),
    };
    let pairs = query(q, fields)?;
    if route == "threads" {
        for &(key, value) in &pairs {
            if key == "ids" {
                check(pairs.len() == 2 && pairs.contains(&("view", "all")))?;
                let mut ids = HashSet::new();
                for part in value.split('.') {
                    check(ids.len() < 8 && ids.insert(decimal(part, 1)?))?;
                }
            } else if key == "view" {
                check(matches!(value, "all" | "running" | "attention" | "unread" | "archived"))?;
            }
        }
    }
    Ok(true)
}

pub enum Native<'a> {
    File(u64, &'a str),
    Page(u64, Option<&'a str>),
    Document(u64, &'a str, Option<u64>),
    Apps(u64),
    Output,
    Run(u64),
    Terminals(u64),
    Create(u64),
    Row(u64, u64),
    Context,
    Handle,
    Accepted,
    Browser(u64),
}
use Native::*;
impl<'a> Native<'a> {
    pub fn parse(
        method: &str,
        path: &'a str,
        q: Option<&str>,
        body: &mut Option<Value>,
        owner: &str,
    ) -> Result<Self> {
        if method != "GET" && q.is_some() {
            return Err(Forbidden);
        }
        let parts: Vec<_> = path.split('/').collect();
        let task = |s: &str| decimal(s, 1);
        let empty = q.is_none();

        match (method, &parts[..]) {
            ("GET", ["api", "code-workspaces", t]) => {
                if let Some(q) = q {
                    check(q.strip_prefix("taskIncarnation=").is_some_and(|s| hex(s, 64)))?;
                }
                Ok(File(task(t)?, "describe"))
            }
            ("POST", ["api", "code-workspaces", t, op]) => {
                files::request(op, body.as_mut().ok_or(Invalid)?)?;
                Ok(File(task(t)?, op))
            }
            ("GET", ["api", "desktop-browser", "runtime", "tasks", t, "initial"]) if empty => {
                Ok(Browser(task(t)?))
            }
            (_, ["api", "desktop-workspace", "tasks", t, rest @ ..]) => {
                let t = task(t)?;
                match (method, rest) {
                    ("GET", ["artefacts"]) => {
                        position(q, "after", 1)?;
                        Ok(Page(t, None))
                    }
                    ("GET", ["artefacts", id, "versions"]) => {
                        artefacts::name(id)?;
                        position(q, "after", 1)?;
                        Ok(Page(t, Some(id)))
                    }
                    ("GET", ["artefacts", id]) => {
                        artefacts::name(id)?;
                        Ok(Document(t, id, position(q, "revision", 1)?))
                    }
                    ("GET", ["apps"]) if empty => Ok(Apps(t)),
                    ("GET", ["apps", run, "output"]) if validate::uuid(run) => {
                        position(q, "after", 0)?;
                        Ok(Output)
                    }
                    ("POST", ["apps", run]) if validate::uuid(run) => {
                        let b = body.as_mut().ok_or(Invalid)?;
                        keys(b, "type")?;
                        Ok(if one(&b["type"], "allow decline stop again help")? == "again" {
                            Run(t)
                        } else {
                            Accepted
                        })
                    }
                    ("GET", ["terminals"]) if empty => Ok(Terminals(t)),
                    ("POST", ["terminals"]) => {
                        terminal::create(body.as_mut().ok_or(Invalid)?, owner)?;
                        Ok(Create(t))
                    }
                    ("GET", ["terminals", n, "context"]) => {
                        task(n)?;
                        check(
                            q.and_then(|s| s.strip_prefix("generation="))
                                .is_some_and(validate::uuid),
                        )?;
                        Ok(Context)
                    }
                    ("DELETE", ["terminals", n]) => {
                        task(n)?;
                        Ok(Accepted)
                    }
                    ("POST", ["terminals", n]) => {
                        let n = task(n)?;
                        Ok(match terminal::action(body.as_mut().ok_or(Invalid)?)? {
                            "rerun" => Row(t, n),
                            "share" => Handle,
                            _ => Accepted,
                        })
                    }
                    _ => Err(Forbidden),
                }
            }
            _ => Err(Forbidden),
        }
    }
    pub fn limit(&self) -> usize {
        match self {
            File(_, "read") => 12 * MIB,
            Document(..) => 8 * MIB,
            Browser(_) => 6 * MIB,
            Apps(_) | Terminals(_) => 4 * MIB,
            File(..) | Page(..) | Run(_) | Output => 512 * 1024,
            Context => 64 * 1024,
            _ => 256 * 1024,
        }
    }
    pub fn project(self, mut v: Value, scope: &str) -> Result<Value> {
        match self {
            File(t, op) => files::response(&mut v, t, op)?,
            Page(t, id) => artefacts::page(&mut v, t, id)?,
            Document(t, id, r) => artefacts::document(&mut v, t, id, r)?,
            Apps(t) => {
                project(&mut v, "apps")?;
                for app in list(&mut v["apps"], 256)? {
                    apps::run(app, t)?;
                }
            }
            Run(t) => apps::run(&mut v, t)?,
            Output => {
                project(&mut v, "text next more gap")?;
                text(&v["text"], 256 * 1024)?;
                count(&v["next"])?;
                flag(&v["more"])?;
                flag(&v["gap"])?;
            }
            Terminals(t) => terminal::rows(&mut v, t)?,
            Create(t) => terminal::row(&mut v, t, None)?,
            Row(t, n) => terminal::row(&mut v, t, Some(n))?,
            Context => v = json!({"text":text(&v["text"],64*1024)?}),
            Handle => v = json!({"handle":id(&v["handle"])?}),
            Accepted => {
                check(v["accepted"] == true)?;
                v = json!({"accepted":true});
            }
            Browser(t) => browser::state(&mut v, t, scope)?,
        }
        Ok(v)
    }
}
