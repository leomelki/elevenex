//! Only validated workspace operations reach a fresh engine stream.
use super::*;
use futures_util::stream;
use tokio::time::{Instant, timeout_at};

pub(super) async fn forward(
    state: &State,
    scope: &Scope,
    path: &str,
    parts: &http::request::Parts,
    mut value: Option<Value>,
    delivery: &mut Delivery,
) -> Result<Reply> {
    let (method, q, h) = (parts.method.as_str(), parts.uri.query(), &parts.headers);
    let portable = routes::portable(method, path, q)?;
    let events = portable && path.ends_with("/events");
    let cursor = header(h, "last-event-id")?;
    check(!events || header(h, "accept")? == Some("text/event-stream"))?;
    if let Some(s) = cursor {
        check(
            events
                && (1..=128).contains(&s.len())
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_:.-".contains(&b)),
        )?;
    }
    let native = if portable {
        None
    } else {
        Some(routes::Native::parse(method, path, q, &mut value, &state.owner)?)
    };
    let cost = native.as_ref().map_or(0, |n| n.limit());
    let budget = state.budget.clone().try_acquire_many_owned(cost as u32).map_err(|_| Busy)?;
    let stream = if events {
        Some(state.streams.clone().try_acquire_owned().map_err(|_| Busy)?)
    } else {
        None
    };
    let mut address =
        if portable { format!("/api/client/v1/{}", &path[4..]) } else { format!("/{path}") };
    if let Some(q) = q {
        address.push('?');
        address.push_str(q);
    }
    let kind = if events { "text/event-stream" } else { "application/json" };
    let mut req = Request::builder().method(method).uri(address).header("accept", kind);
    let token = if portable {
        let token = scope.token()?;
        req = req
            .header("origin", "app://elevenex")
            .header("x-elevenex-client-token", &token)
            .header("x-elevenex-client-scope", &scope.id);
        if let Some(s) = cursor {
            req = req.header("last-event-id", s);
        }
        Some(token)
    } else {
        None
    };
    if matches!(native, Some(routes::Native::Create(_))) {
        state.terminals.store(true, Ordering::Release);
    }
    let answer = state.engine.request(req, value).await?;
    let status = answer.response.status();
    if status == 401 {
        if let Some(token) = token {
            return Err(scope.denied(&token));
        }
        return Err(Unavailable);
    }
    if status.is_client_error() || status.is_server_error() {
        let reason = answer.json(8192).await.unwrap_or(Value::Null);
        let code = reason["code"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 80
                    && s.bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
            })
            .filter(|s| Some(*s) != token.as_deref())
            .unwrap_or("refused");
        let message = reason["message"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 3000
                    && s.encode_utf16().count() <= 1000
                    && !s.chars().any(|c| {
                        c.is_control()
                            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    })
                    && !s.contains(&state.owner)
                    && !token.as_ref().is_some_and(|t| s.contains(t))
            })
            .unwrap_or("The machine refused the request.");
        return Ok(json(status, json!({"code":code,"message":message})));
    }
    if !status.is_success() || !answer.content(kind) {
        return Err(Unavailable);
    }
    if let Some(native) = native {
        let v = answer.json(cost).await?;
        let data = native.project(v, &scope.id).map_err(|_| Unavailable)?.to_string();
        delivery.budget = Some(budget);
        return Ok(response(status, kind, data));
    }
    if path == "api/info" {
        let info = answer.json(65536).await?;
        if info["backendSha"] != state.sha {
            return Err(Unavailable);
        }
        return Ok(json(status, json!({"backendSha":state.sha,"machineId":state.machine})));
    }
    let limit = if path.ends_with("/chat/events") {
        4 * MIB
    } else if events {
        2 * MIB
    } else {
        28 * MIB
    };
    let deadline = Instant::now() + Duration::from_secs(if events { 960 } else { 190 });
    let end = scope.end.clone();
    let incoming = answer.response.into_body();

    let chunks = stream::try_unfold(
        (incoming, answer.driver, stream, 0usize, false),
        move |(mut body, driver, permit, mut bytes, mut newline)| {
            let end = end.clone();
            async move {
                let fail = || io::Error::other("Workspace response interrupted");
                loop {
                    let next = tokio::select! {
                        biased;
                        _=end.cancelled()=>return Err(fail()),
                        next=timeout_at(deadline,body.frame())=>next.map_err(|_|fail())?
                    };
                    let Some(frame) = next else { return Ok(None) };
                    let Ok(data) = frame.map_err(|_| fail())?.into_data() else { continue };
                    if events {
                        for &b in &data {
                            bytes += 1;
                            if bytes > limit {
                                return Err(fail());
                            }
                            if b == 13 {
                                continue;
                            }
                            if b == 10 && newline {
                                bytes = 0;
                            }
                            newline = b == 10;
                        }
                    } else {
                        bytes += data.len();
                        if bytes > limit {
                            return Err(fail());
                        }
                    }
                    return Ok(Some((data, (body, driver, permit, bytes, newline))));
                }
            }
        },
    );
    Ok(response(status, kind, Body::from_stream(chunks)))
}
