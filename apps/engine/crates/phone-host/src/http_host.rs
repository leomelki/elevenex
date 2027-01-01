use super::*;
mod forward;
use forward::forward;
use http::{HeaderMap, HeaderValue, Method, StatusCode};
use http_body_util::{BodyExt, Limited};
use validate::{check, decimal};

include!(concat!(env!("OUT_DIR"), "/assets.rs"));

fn asset(path: &str) -> Option<&'static [u8]> {
    ASSETS.binary_search_by_key(&path, |(name, _)| name).ok().map(|i| ASSETS[i].1)
}
pub fn index() -> Option<&'static str> {
    #[cfg(test)]
    if ASSETS.is_empty() {
        return Some(
            r#"<head></head><ex-phone-root ngcspnonce="__ELEVENEX_PHONE_NONCE__"></ex-phone-root>"#,
        );
    }
    std::str::from_utf8(asset("/index.html")?).ok()
}
fn mime(path: &str) -> Result<&'static str> {
    Ok(match path.rsplit('.').next() {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("webmanifest") => "application/manifest+json",
        Some("ico") => "image/x-icon",
        Some("png") => "image/png",
        Some("svg") => "image/svg+xml",
        Some("jpg") => "image/jpeg",
        Some("webp") => "image/webp",
        _ => return Err(Forbidden),
    })
}
fn response(status: StatusCode, kind: &'static str, body: impl Into<Body>) -> Reply {
    let mut r = Response::new(body.into());
    *r.status_mut() = status;
    r.headers_mut().insert("content-type", HeaderValue::from_static(kind));
    r
}
fn json(status: StatusCode, body: Value) -> Reply {
    response(status, "application/json", body.to_string())
}
fn failure(f: Failure) -> Reply {
    let (status, code) = match f {
        Invalid => (StatusCode::BAD_REQUEST, "invalid-request"),
        Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
        Stale => (StatusCode::CONFLICT, "stale-scope"),
        Conflict => (StatusCode::CONFLICT, "revision-conflict"),
        Large => (StatusCode::PAYLOAD_TOO_LARGE, "too-large"),
        Busy => (StatusCode::TOO_MANY_REQUESTS, "busy"),
        Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
    };
    let message = match f {
        Stale => "Open this machine again.",
        Conflict => "Device data changed. Read the current revision before saving.",
        Busy => "Too many requests. Try again shortly.",
        Large => "This request is too large.",
        Invalid => "Check the request and try again.",
        Forbidden => "This operation is unavailable here.",
        Unavailable => "The machine is unavailable. Check its state before trying again.",
    };
    json(status, json!({"code":code,"message":message}))
}
#[derive(Default)]
pub struct Delivery {
    pub end: CancellationToken,
    budget: Option<tokio::sync::OwnedSemaphorePermit>,
    logout: Option<tokio_util::sync::DropGuard>,
}

pub async fn handle(
    state: Arc<State>,
    request: Request<Incoming>,
    delivery: &mut Delivery,
) -> Reply {
    let mut r = dispatch(&state, request, delivery).await.unwrap_or_else(failure);
    let h = r.headers_mut();
    for (name, value) in [
        ("cache-control", "no-store"),
        ("x-content-type-options", "nosniff"),
        ("referrer-policy", "no-referrer"),
        ("cross-origin-resource-policy", "same-origin"),
        ("cross-origin-opener-policy", "same-origin"),
        ("x-frame-options", "DENY"),
        ("permissions-policy", "camera=(), microphone=(), geolocation=(), usb=()"),
        (
            "content-security-policy",
            "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        ),
    ] {
        h.entry(name).or_insert(HeaderValue::from_static(value));
    }
    r
}
fn header<'a>(h: &'a HeaderMap, name: &str) -> Result<Option<&'a str>> {
    h.get(name).map(|v| v.to_str().map_err(|_| Forbidden)).transpose()
}
fn admit(state: &State, req: &Request<Incoming>, ws: bool) -> Result<usize> {
    routes::address(req.uri())?;
    let h = req.headers();
    let get = req.method() == Method::GET;
    let origin = format!("http://{}", state.host);
    let agent = header(h, "user-agent")?.unwrap_or_default();
    if header(h, "host")? != Some(state.host.as_str())
        || (!get || ws || h.contains_key("origin")) && header(h, "origin")? != Some(&origin)
        || header(h, "sec-fetch-site")?.is_some_and(|s| {
            s != "same-origin" && !(get && !ws && s == "none" && req.uri().path() == "/phone/")
        })
        || !USER_AGENT_SUFFIX
            .split_whitespace()
            .all(|token| agent.split_ascii_whitespace().any(|s| s == token))
        || h.keys().any(|k| {
            h.get_all(k).iter().count() != 1
                || matches!(
                    k.as_str(),
                    "authorization"
                        | "proxy-authorization"
                        | "cookie"
                        | "content-encoding"
                        | "transfer-encoding"
                        | "expect"
                        | "trailer"
                )
                || (k.as_str().starts_with("x-elevenex-")
                    && !matches!(
                        k.as_str(),
                        "x-elevenex-launch" | "x-elevenex-document" | "x-elevenex-phone"
                    ))
                || (!ws && k.as_str().starts_with("sec-websocket-"))
        })
    {
        return Err(Forbidden);
    }
    let len = decimal(header(h, "content-length")?.unwrap_or("0"), 0)?;
    if len > 12 * MIB as u64 {
        return Err(Large);
    }
    check(len == 0 || matches!(*req.method(), Method::POST | Method::PATCH))?;
    Ok(len as usize)
}
fn launch(state: &State, h: &HeaderMap) -> Result<Reply> {
    if header(h, LAUNCH_HEADER)? != Some(&state.launch)
        || h.contains_key("x-elevenex-document")
        || h.contains_key("x-elevenex-phone")
        || header(h, "sec-fetch-dest")?.is_some_and(|s| s != "document")
        || state.launched.swap(true, Ordering::AcqRel)
    {
        return Err(Forbidden);
    }
    let nonce = secret().map_err(|_| Unavailable)?;
    let html = index().ok_or(Unavailable)?.replace("__ELEVENEX_PHONE_NONCE__", &nonce).replacen(
        "</head>",
        &format!(r#"<meta name="elevenex-connect" content="{}"></head>"#, state.document),
        1,
    );
    let csp = format!(
        "default-src 'none'; script-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; manifest-src 'self'; font-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'nonce-{nonce}'; connect-src 'self' ws://{}",
        state.host
    );
    let mut r = response(StatusCode::OK, "text/html; charset=utf-8", html);
    r.headers_mut().insert("content-security-policy", csp.parse().map_err(|_| Unavailable)?);
    Ok(r)
}

async fn dispatch(
    state: &Arc<State>,
    req: Request<Incoming>,
    delivery: &mut Delivery,
) -> Result<Reply> {
    let ws = req.headers().contains_key("upgrade");
    let len = admit(state, &req, ws)?;
    if state.retiring.load(Ordering::Acquire) {
        return Err(Forbidden);
    }
    let (parts, body) = req.into_parts();
    let (uri, h, method) = (&parts.uri, &parts.headers, parts.method.as_str());
    let path = uri.path();
    let q = uri.query();
    if method == "GET" && path == "/phone/" && q.is_none() && !ws {
        return launch(state, h);
    }
    if !state.launched.load(Ordering::Acquire) || h.contains_key(LAUNCH_HEADER) {
        return Err(Forbidden);
    }
    let Some(route) = path.strip_prefix("/phone/") else {
        if method != "GET"
            || q.is_some()
            || ws
            || h.contains_key("x-elevenex-document")
            || h.contains_key("x-elevenex-phone")
        {
            return Err(Forbidden);
        }
        return Ok(response(StatusCode::OK, mime(path)?, asset(path).ok_or(Forbidden)?));
    };
    if ws {
        if method != "GET"
            || h.contains_key("content-length")
            || h.contains_key("x-elevenex-document")
            || h.contains_key("x-elevenex-phone")
            || header(h, "sec-websocket-protocol")? != Some(&format!("elevenex.{}", state.document))
        {
            return Err(Forbidden);
        }
        return sockets::upgrade(state, Request::from_parts(parts, body));
    }
    if header(h, "x-elevenex-phone")? != Some("1")
        || header(h, "x-elevenex-document")? != Some(&state.document)
        || !matches!(method, "GET" | "POST" | "PATCH" | "DELETE")
        || method != "GET" && q.is_some()
    {
        return Err(Forbidden);
    }
    let scoped = route.split_once('/');
    let scope = scoped
        .map(|(id, _)| {
            if !validate::uuid(id) {
                return Err(Forbidden);
            }
            state.require(id)
        })
        .transpose()?;
    let limit = match scoped {
        None if route == "device" => device::MAX,
        None | Some((_, "close" | "exports" | "exports/status" | "exports/cancel")) => 1024,
        Some((_, r)) if r.starts_with("api/code-workspaces/") && r.ends_with("/write") => 12 * MIB,
        _ => 2 * MIB,
    };
    if len > limit {
        return Err(Large);
    }
    let _upload = state.uploads.clone().try_acquire_many_owned(len as u32).map_err(|_| Busy)?;
    let value = if len > 0 {
        let kind = header(h, "content-type")?.ok_or(Invalid)?;
        let (kind, charset) = kind.split_once(';').unwrap_or((kind, "charset=utf-8"));
        check(
            kind.trim().eq_ignore_ascii_case("application/json")
                && charset.trim().eq_ignore_ascii_case("charset=utf-8"),
        )?;
        let cancelled = scope.as_ref().map_or(&state.stop, |scope| &scope.end);
        let data = tokio::select! {
            biased;
            _ = cancelled.cancelled() => return Err(Stale),
            result = timeout(Duration::from_secs(20), Limited::new(body, len).collect()) =>
                result.map_err(|_|Invalid)?.map_err(|_|Invalid)?.to_bytes()
        };
        check(data.len() == len)?;
        if let Some((_, path @ ("exports" | "exports/status" | "exports/cancel"))) = scoped {
            let scope = scope.as_ref().ok_or(Forbidden)?;
            if method != "POST" || h.contains_key("last-event-id") {
                return Err(Forbidden);
            }
            // Decode from the original bytes so duplicate fields also fail closed.
            let (status, ack) = tokio::select! {
                biased;
                _ = scope.end.cancelled() => return Err(Stale),
                result = timeout(Duration::from_secs(30), exports::request(state, scope, path, &data)) =>
                    result.map_err(|_|Unavailable)??,
            };
            state.require(&scope.id)?;
            delivery.end = scope.end.clone();
            return Ok(json(status, ack));
        }
        let v: Value = serde_json::from_slice(&data).map_err(|_| Invalid)?;
        check(v.is_object())?;
        Some(v)
    } else {
        None
    };
    if state.retiring.load(Ordering::Acquire) || state.stop.is_cancelled() {
        return Err(Stale);
    }
    if route == "device"
        && q.is_none()
        && matches!((method, value.is_some()), ("GET", false) | ("POST", true))
    {
        delivery.budget = Some(
            state.budget.clone().try_acquire_many_owned(device::MAX as u32).map_err(|_| Busy)?,
        );
        let data = state.device.access(&state.engine.jobs, value).await?;
        return Ok(response(StatusCode::OK, "application/json", data));
    }
    if scoped.is_none() || scoped.is_some_and(|(_, path)| path == "close") {
        if method != "POST" || value != Some(json!({})) {
            return Err(Forbidden);
        }
        match (route, scope) {
            ("open", None) => return Ok(json(StatusCode::OK, state.open().await?)),
            ("logout", None) => {
                state.retiring.store(true, Ordering::Release);
                if let Some(old) = state.scope.lock().take() {
                    old.end.cancel();
                }
                // Deny further access now, stop TCP after the final 204 drains.
                delivery.logout = Some(state.stop.clone().drop_guard());
            }
            (_, Some(scope)) => {
                state.require(&scope.id)?;
                scope.end.cancel();
            }
            _ => return Err(Forbidden),
        }
        let mut r = Response::new(Body::empty());
        *r.status_mut() = StatusCode::NO_CONTENT;
        return Ok(r);
    }
    let scope = scope.ok_or(Forbidden)?;
    let (_, path) = scoped.ok_or(Forbidden)?;
    let work = forward(state, &scope, path, &parts, value, delivery);
    let reply = tokio::select! {
        biased;
        _ = scope.end.cancelled() => return Err(Stale),
        result = timeout(Duration::from_secs(190),work) => result.map_err(|_|Unavailable)??,
    };
    state.require(&scope.id)?;
    delivery.end = scope.end.clone();
    Ok(reply)
}
