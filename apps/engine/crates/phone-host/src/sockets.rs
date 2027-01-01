//! Two independent handshakes. The WebView proof is never forwarded.
use super::{
    validate::{check, decimal},
    *,
};
use base64::{Engine, prelude::BASE64_STANDARD};
use futures_util::{SinkExt, StreamExt};
use tokio::time::Instant;
use tokio_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{
        Message,
        handshake::derive_accept_key,
        protocol::{CloseFrame, Role, WebSocketConfig},
    },
};

enum Viewer {
    Terminal(u64, u64),
    App,
    Browser(u64, Box<browser::Browser>),
}
impl Viewer {
    fn parse(path: &str, q: Option<&str>) -> Result<Self> {
        match path.split('/').collect::<Vec<_>>().as_slice() {
            ["api", "desktop-workspace", "tasks", t, "terminals", n, "view"] => {
                for (key, value) in routes::query(q, "after generation")? {
                    if key == "after" {
                        decimal(value, 0)?;
                    } else {
                        check(validate::uuid(value))?;
                    }
                }
                Ok(Self::Terminal(decimal(t, 1)?, decimal(n, 1)?))
            }
            ["api", "desktop-workspace", "tasks", t, "apps", run, "view"]
                if q.is_none() && validate::uuid(run) =>
            {
                decimal(t, 1)?;
                Ok(Self::App)
            }
            ["api", "desktop-browser", "runtime", "tasks", t, "stream"] if q.is_none() => {
                Ok(Self::Browser(decimal(t, 1)?, Box::default()))
            }
            _ => Err(Forbidden),
        }
    }
    fn limits(&self) -> (usize, usize) {
        match self {
            Self::App => (8192, 8 * MIB),
            Self::Terminal(..) => (MIB / 2, 5 * MIB),
            Self::Browser(..) => (MIB / 2, 3_100_000),
        }
    }
    fn input(&mut self, s: &str, state: &State, scope: &str) -> Result<(bool, Message)> {
        let v: Value = serde_json::from_str(s).map_err(|_| Invalid)?;
        let mut forward = true;
        let mut data = v;
        match self {
            Self::Terminal(..) => terminal::input(&data)?,
            Self::App => apps::input(&data)?,
            Self::Browser(task, browser) => {
                (forward, data) = browser.phone_message(data, state, scope, *task)?
            }
        }
        let data = data.to_string();
        check(data.len() <= self.limits().0)?;
        Ok((forward, Message::text(data)))
    }
    async fn interrupted(&self) -> bool {
        match self {
            Self::Browser(_, browser) => browser.interrupted().await,
            _ => std::future::pending().await,
        }
    }
    fn output(&mut self, m: Message, scope: &str) -> Result<Option<Message>> {
        let msg = match (self, m) {
            (Self::Terminal(t, n), Message::Binary(bytes)) => {
                Message::binary(terminal::frame(bytes, *t, *n)?)
            }
            (Self::App, Message::Binary(bytes)) => {
                apps::picture(&bytes)?;
                Message::binary(bytes)
            }
            (Self::App, Message::Text(s)) if s.len() <= 16384 => Message::text(
                apps::shown(serde_json::from_str(&s).map_err(|_| Invalid)?)?.to_string(),
            ),
            (Self::Browser(_, browser), Message::Binary(bytes)) => {
                if !browser.picture(&bytes)? {
                    return Ok(None);
                }
                Message::binary(bytes)
            }
            (Self::Browser(t, browser), Message::Text(s)) if s.len() <= MIB / 2 => {
                let Some(v) = browser.engine_message(&s, *t, scope)? else {
                    return Ok(None);
                };
                let data = v.to_string();
                check(data.len() <= MIB / 2)?;
                Message::text(data)
            }
            _ => return Err(Invalid),
        };
        Ok(Some(msg))
    }
}
pub fn upgrade(state: &Arc<State>, mut req: Request<Incoming>) -> Result<Reply> {
    let h = req.headers();
    let get = |key: &str| h.get(key).and_then(|v| v.to_str().ok()).ok_or(Forbidden);
    check(
        req.version() == http::Version::HTTP_11
            && get("upgrade")?.eq_ignore_ascii_case("websocket")
            && get("connection")?.split(',').any(|s| s.trim().eq_ignore_ascii_case("upgrade"))
            && get("sec-websocket-version")? == "13",
    )?;
    let key = get("sec-websocket-key")?;
    check(key.len() == 24 && BASE64_STANDARD.decode(key).is_ok_and(|b| b.len() == 16))?;
    let (id, path) = req
        .uri()
        .path()
        .strip_prefix("/phone/")
        .and_then(|s| s.split_once('/'))
        .ok_or(Forbidden)?;
    let scope = state.require(id)?;
    let mut viewer = Viewer::parse(path, req.uri().query())?;
    let permit = state.streams.clone().try_acquire_owned().map_err(|_| Busy)?;
    let url = format!(
        "ws://engine/{path}{}",
        req.uri().query().map(|q| format!("?{q}")).unwrap_or_default()
    );
    let response = Response::builder()
        .status(101)
        .header("connection", "Upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-accept", derive_accept_key(key.as_bytes()))
        .header("sec-websocket-protocol", get("sec-websocket-protocol")?)
        .body(Body::empty())
        .map_err(|_| Invalid)?;
    let upgraded = hyper::upgrade::on(&mut req);
    let open = state.engine.opener.clone();
    let workspace = state.clone();
    state.engine.jobs.spawn(async move {
        let _held = permit;
        let work = async {
            let Ok(socket) = upgraded.await else { return };
            let (input, output) = viewer.limits();
            let config = |limit| {
                Some(
                    WebSocketConfig::default()
                        .max_message_size(Some(limit))
                        .max_frame_size(Some(limit)),
                )
            };
            let mut phone =
                WebSocketStream::from_raw_socket(TokioIo::new(socket), Role::Server, config(input))
                    .await;
            let connect = async {
                let stream = open().await.ok()?;
                client_async_with_config(url, stream, config(output)).await.ok()
            };
            let Ok(Some((mut upstream, _))) = timeout(Duration::from_secs(15), connect).await
            else {
                return;
            };
            if let Viewer::Browser(task, browser) = &mut viewer {
                browser.panel = scope.panel(*task);
            }
            let _ = relay(viewer, &workspace, &scope.id, &mut phone, &mut upstream).await;
        };
        tokio::select! {
            biased;
            _ = scope.end.cancelled() => {},
            _ = timeout(Duration::from_secs(3600), work) => {}
        }
    });
    Ok(response)
}
async fn relay<S: Duplex>(
    mut viewer: Viewer,
    state: &State,
    scope: &str,
    phone: &mut WebSocketStream<S>,
    engine: &mut WebSocketStream<Stream>,
) -> Result<()> {
    let mut ping = tokio::time::interval(Duration::from_secs(15));
    ping.tick().await;
    let mut heard_phone = Instant::now();
    let mut heard_engine = heard_phone;
    loop {
        if let Viewer::Browser(_, browser) = &mut viewer
            && let Some(n) = browser.abandoned_inspection()
        {
            let failed = json!({"id":n,"failed":true});
            timeout(Duration::from_secs(10), phone.send(Message::text(failed.to_string())))
                .await
                .map_err(|_| Unavailable)?
                .map_err(|_| Unavailable)?;
        }
        if let Viewer::Browser(_, browser) = &mut viewer
            && let Some(part) = browser.next_read()
        {
            timeout(Duration::from_secs(10), engine.send(Message::text(part.to_string())))
                .await
                .map_err(|_| Unavailable)?
                .map_err(|_| Unavailable)?;
        }
        let (mut to_engine, msg) = tokio::select! {
            timed_out = viewer.interrupted() => {
                if timed_out { return Err(Unavailable); }
                if let Viewer::Browser(_, browser) = &mut viewer {
                    browser.finish_download();
                }
                continue;
            }
            next = phone.next() => { heard_phone = Instant::now(); (true, next) }
            next = engine.next() => { heard_engine = Instant::now(); (false, next) }
            _ = ping.tick() => {
                if heard_phone.elapsed().max(heard_engine.elapsed()) > Duration::from_secs(40) {
                    return Err(Unavailable);
                }
                timeout(Duration::from_secs(10), phone.send(Message::Ping(Default::default())))
                    .await.map_err(|_|Unavailable)?.map_err(|_|Unavailable)?;
                continue;
            }
        };
        let Some(Ok(msg)) = msg else { break };
        let close = msg.is_close();
        let msg = match msg {
            Message::Close(frame) => Message::Close(frame.map(|f| CloseFrame {
                code: f.code,
                reason: if u16::from(f.code) == 4001 { "taken".into() } else { "".into() },
            })),
            Message::Pong(_) => continue,
            Message::Ping(_) => continue,
            Message::Text(s) if to_engine => {
                let (forward, message) = viewer.input(&s, state, scope)?;
                to_engine = forward;
                message
            }
            _ if to_engine => return Err(Invalid),
            _ => {
                let Some(reply) = viewer.output(msg, scope)? else { continue };
                reply
            }
        };
        let write =
            async { if to_engine { engine.send(msg).await } else { phone.send(msg).await } };
        timeout(Duration::from_secs(20), write)
            .await
            .map_err(|_| Unavailable)?
            .map_err(|_| Unavailable)?;
        if close {
            break;
        }
    }
    Ok(())
}
