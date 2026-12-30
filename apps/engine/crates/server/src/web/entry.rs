//! The only way in: who, what, may they, and how long.

use super::{
    Access, Answer, Body as Takes, Call, Principal, Route, Way,
    reply::{refuse, refuse_with, with_status},
    route::Params,
};
use crate::app::App;
use axum::body::Body;
use axum::body::HttpBody;
use base::{Context, Error, Kind, Result};
use bytes::Bytes;
use futures_util::{FutureExt, StreamExt};
use http::{
    HeaderMap, HeaderName, HeaderValue, Method, Response, StatusCode, header, request::Parts,
};
use http_body_util::{BodyExt, Limited};
use remote::is_token;
use std::{panic::AssertUnwindSafe, sync::Arc, time::Duration};

/// The desktop's windows are served from here. Other pages have no business
/// with the engine, whatever credential they found.
const WINDOW: &str = "app://elevenex";
const WINDOW_ROUTES: &str = "/api/client/v1/";
const TOKEN: &str = "x-elevenex-client-token";
const SCOPE: &str = "x-elevenex-client-scope";
const WINDOW_HEADERS: [&str; 4] = ["content-type", "last-event-id", TOKEN, SCOPE];
const QUERY: usize = 64 * 1024;
/// A body that is not here by then is not coming.
const UPLOAD: Duration = Duration::from_secs(60);
const READ_ANYWAY: usize = 8 << 20;

pub async fn answer<B>(app: Arc<App>, way: Way, request: http::Request<B>) -> Response<Body>
where
    B: HttpBody<Data = Bytes> + Send + 'static,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    let (parts, body) = request.into_parts();
    let body = Body::new(body);
    let mut response = if parts.uri.path().starts_with(WINDOW_ROUTES) && way != Way::Tools {
        from_window(app, parts, body).await
    } else {
        from_machine(app, way, parts, body).await
    };
    let headers = response.headers_mut();
    headers.entry(header::CACHE_CONTROL).or_insert(HeaderValue::from_static("no-store"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

/// The desktop's main process, an agent, or somebody who wants to know whether
/// the engine is up.
async fn from_machine(app: Arc<App>, way: Way, parts: Parts, body: Body) -> Response<Body> {
    let mut who = Principal::of_machine(&app.key, way, &parts.headers);
    let found = app.table.find(&parts.method, parts.uri.path());
    let found = found.filter(|(route, _)| way != Way::Tools || route.access == Access::Agent);
    let Some((route, params)) = found else {
        return refuse_with(StatusCode::NOT_FOUND, None, &who);
    };
    if route.access == Access::Agent {
        who = match agent(&app, &parts.headers).await {
            Ok(who) => who,
            Err(error) => return refuse(&error, &Principal::Anyone, false),
        };
    }
    run(&app, route, params, who, parts, body).await
}

async fn agent(app: &App, headers: &HeaderMap) -> Result<Principal> {
    // A browser that was talked into calling us would say where it is.
    let token = one(headers, "authorization").and_then(|value| value.strip_prefix("Bearer "));
    match token {
        Some(token) if is_token(token) && !headers.contains_key(header::ORIGIN) => {
            let session = app.sessions.authenticate(token).await?;
            Ok(session.map_or(Principal::Anyone, Principal::Agent))
        }
        _ => Ok(Principal::Anyone),
    }
}

async fn from_window(app: Arc<App>, parts: Parts, body: Body) -> Response<Body> {
    let mut response = if one(&parts.headers, "origin") == Some(WINDOW) {
        let mut response = window(&app, parts, body).await;
        let allowed = HeaderValue::from_static(WINDOW);
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, allowed);
        response
    } else {
        refuse_with(StatusCode::FORBIDDEN, None, &Principal::Anyone)
    };
    response.headers_mut().append(header::VARY, HeaderValue::from_static("Origin"));
    response
}

async fn window(app: &Arc<App>, parts: Parts, body: Body) -> Response<Body> {
    let no = |status| refuse_with(status, None, &Principal::Anyone);
    let preflight = parts.method == Method::OPTIONS;
    let method = if preflight {
        let asked = one(&parts.headers, "access-control-request-method");
        asked.and_then(|name| name.parse().ok()).unwrap_or(Method::OPTIONS)
    } else {
        parts.method.clone()
    };
    let path = format!("/api/{}", &parts.uri.path()[WINDOW_ROUTES.len()..]);
    let query = parts.uri.query().map_or(0, str::len);
    let found = app.table.find(&method, &path).filter(|(route, _)| route.is_for_clients());
    let Some((route, params)) =
        found.filter(|_| query == 0 || (method == Method::GET && query <= QUERY))
    else {
        return no(StatusCode::NOT_FOUND);
    };

    // One plain body of a known size, or none.
    let headers = &parts.headers;
    let length = match headers.get(header::CONTENT_LENGTH) {
        None => Some(0),
        Some(_) => one(headers, "content-length").and_then(|text| text.parse::<u64>().ok()),
    };
    let unusual = ["transfer-encoding", "content-encoding", "upgrade"];
    if unusual.iter().any(|name| headers.contains_key(*name))
        || length.is_none_or(|length| length > 0 && (preflight || method == Method::GET))
    {
        return no(StatusCode::BAD_REQUEST);
    }

    if preflight {
        let names = one(headers, "access-control-request-headers").unwrap_or_default();
        let known =
            |name: &str| WINDOW_HEADERS.iter().any(|known| name.trim().eq_ignore_ascii_case(known));
        if !names.split(',').all(known) {
            return no(StatusCode::FORBIDDEN);
        }
        let mut response = with_status(StatusCode::NO_CONTENT, Body::empty());
        let allow = |text: &str| HeaderValue::from_str(text).ok();
        for (name, value) in [
            (header::ACCESS_CONTROL_ALLOW_METHODS, allow(method.as_str())),
            (header::ACCESS_CONTROL_ALLOW_HEADERS, allow(&WINDOW_HEADERS.join(", "))),
        ] {
            response.headers_mut().extend(value.map(|value| (name, value)));
        }
        return response;
    }

    let token = one(headers, TOKEN).filter(|token| is_token(token));
    let Some(client) = token.and_then(|token| app.clients.authenticate(token)) else {
        return no(StatusCode::UNAUTHORIZED);
    };
    if one(headers, SCOPE) != Some(&*client.scope) {
        return no(StatusCode::FORBIDDEN);
    }
    run(app, route, params, Principal::Client(client), parts, body).await
}

/// The value of a header that was sent exactly once.
fn one<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?;
    if values.next().is_some() { None } else { value.to_str().ok() }
}

async fn run(
    app: &Arc<App>,
    route: &Route,
    params: Params,
    who: Principal,
    parts: Parts,
    body: Body,
) -> Response<Body> {
    if !route.allows(&who, &params) {
        let status = match who {
            Principal::Anyone if route.access == Access::Agent => StatusCode::UNAUTHORIZED,
            _ => StatusCode::FORBIDDEN,
        };
        return refuse_with(status, None, &who);
    }
    // Only a remote desktop asks for this, and only small numbers of bytes are
    // worth less than the time.
    let gzip = parts.method == Method::GET
        && !matches!(who, Principal::Anyone)
        && one(&parts.headers, "accept-encoding") == Some("gzip");
    let changing = parts.method != Method::GET;
    let answered = match execute(app, route, params, &who, parts, body, gzip).await {
        Ok(answer) => answer.into_response(gzip).await,
        Err(error) => Err(error),
    };
    answered.unwrap_or_else(|error| {
        if error.kind() == Kind::Internal {
            tracing::error!(?error, "a request failed");
        } else {
            tracing::debug!(?error, "a request was refused");
        }
        refuse(&error, &who, changing)
    })
}

async fn execute(
    app: &Arc<App>,
    route: &Route,
    params: Params,
    who: &Principal,
    mut parts: Parts,
    body: Body,
    gzip: bool,
) -> Result<Answer> {
    let limit = route.within.limit();
    let gate = if limit.is_some() { &app.gates.ordinary } else { &app.gates.open };
    let Ok(permit) = gate.clone().try_acquire_owned() else {
        return Err(Error::unavailable("Elevenex is handling too many requests.").code("busy"));
    };
    let body = receive(route.body, &parts.headers, body).await?;
    // A window may have closed or an agent stopped during the upload. Once
    // dispatched, a mutation survives disconnection, so check before dispatch.
    let ended = match who {
        Principal::Client(client) => client.is_over(),
        Principal::Agent(id) => {
            !matches!(agent(app, &parts.headers).await?, Principal::Agent(now) if now == *id)
        }
        _ => false,
    };
    if ended {
        return Err(Error::forbidden("This credential has expired."));
    }
    for name in ["authorization", "cookie", super::principal::KEY] {
        parts.headers.remove(HeaderName::from_static(name));
    }
    let over = match who {
        Principal::Client(client) => client.ended.child_token(),
        _ => app.life.token().child_token(),
    };
    let call = Call { who: who.clone(), params, parts, body, gzip, over: over.clone(), permit };
    let waits = limit.is_none() || call.parts.method == Method::GET;
    let work = route.call(app.clone(), call);
    let outcome = async {
        if waits {
            // Whoever stops listening ends this with it.
            return unharmed(work).await;
        }
        // A change goes on without its caller: a lost reply is not a wish to
        // stop in the middle.
        app.changes.spawn_graceful(unharmed(work)).await.context(Kind::Internal, FAILED)?
    };
    let cut_short = async {
        over.cancelled().await;
        if limit.is_some() && app.life.ended() {
            // It is given time to finish. Only whoever waits for news has no
            // reason to hold up the end.
            std::future::pending::<()>().await;
        }
    };
    tokio::select! {
        biased;
        outcome = within(limit, outcome) => outcome,
        () = cut_short => Err(Error::unavailable("The connection was closed.").code("closing")),
    }
}

const FAILED: &str = "The request failed unexpectedly.";

/// A bug in one request ends that request.
async fn unharmed<T>(work: impl Future<Output = Result<T>>) -> Result<T> {
    let done = AssertUnwindSafe(work).catch_unwind().await;
    done.unwrap_or_else(|_| Err(Error::internal(FAILED)))
}

async fn within<T>(limit: Option<Duration>, work: impl Future<Output = Result<T>>) -> Result<T> {
    match limit {
        None => work.await,
        Some(limit) => tokio::time::timeout(limit, work).await.unwrap_or_else(|_| {
            Err(Error::timeout("This is taking longer than expected. Look again in a moment.")
                .code("still-running"))
        }),
    }
}

async fn receive(takes: Takes, headers: &HeaderMap, body: Body) -> Result<Bytes> {
    let (limit, json) = match takes {
        Takes::None => (0, false),
        Takes::Json(limit) => (limit, true),
    };
    if HttpBody::is_end_stream(&body) {
        return Ok(Bytes::new());
    }
    if json {
        let kind = one(headers, "content-type").unwrap_or_default();
        let (kind, rest) = kind.split_once(';').unwrap_or((kind, "charset=utf-8"));
        if !kind.trim().eq_ignore_ascii_case("application/json")
            || !rest.trim().eq_ignore_ascii_case("charset=utf-8")
        {
            return Err(Error::invalid("Send this as JSON.").code("not-json"));
        }
    }
    let too_large = || {
        if limit == 0 {
            Error::invalid("This request takes no body.")
        } else {
            Error::too_large("This is too large to send.")
        }
    };
    let size = HttpBody::size_hint(&body).lower();
    if size > limit as u64 {
        // Somebody who is still sending does not hear why it was refused.
        if size <= READ_ANYWAY as u64 {
            let rest = Limited::new(body, READ_ANYWAY).into_data_stream();
            let _ = tokio::time::timeout(UPLOAD, rest.for_each(|_| async {})).await;
        }
        return Err(too_large());
    }
    let received = tokio::time::timeout(UPLOAD, Limited::new(body, limit).collect());
    match received.await {
        Ok(Ok(body)) => Ok(body.to_bytes()),
        Ok(Err(error)) if error.is::<http_body_util::LengthLimitError>() => Err(too_large()),
        Ok(Err(error)) => Err(Error::invalid("The request was cut off.").source_error(error)),
        Err(_) => Err(Error::timeout("The request did not arrive in time.")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_bug_ends_one_request() {
        let broken = async {
            let nothing: Vec<u8> = Vec::new();
            tokio::task::yield_now().await;
            Ok(nothing[0])
        };
        let error = unharmed(broken).await.unwrap_err();
        assert_eq!(super::super::reply::status(&error, true), StatusCode::INTERNAL_SERVER_ERROR);
    }
}
