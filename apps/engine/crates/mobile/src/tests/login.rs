//! Exercise the native queue and the actual HTTP client against a disposable relay.
use super::*;
use connect::{Login, LoginIssue};
use tokio::{
    sync::watch,
    time::{advance, pause, resume, timeout},
};

async fn request(listener: &TcpListener, method: &str) -> (TcpStream, Value) {
    let (mut stream, _) =
        timeout(Duration::from_secs(5), listener.accept()).await.unwrap().unwrap();
    let headers = head(&mut stream).await;
    assert!(headers.starts_with(method));
    if method.starts_with("GET") {
        assert!(headers.contains(&format!("Bearer {}", "t".repeat(43))));
        assert!(headers.contains("x-elevenex-hosts: 1"));
        return (stream, Value::Null);
    }
    let size = headers.split_once("content-length: ").unwrap().1.lines().next().unwrap();
    let mut body = vec![0; size.parse().unwrap()];
    stream.read_exact(&mut body).await.unwrap();
    (stream, serde_json::from_slice(&body).unwrap())
}

async fn begin(listener: &TcpListener, phone: &Phone, wait: bool) -> (Value, Value) {
    let mut command = json!({"type":"sign-in","provider":"google","name":"Phone"});
    if wait {
        command["waitForBrowser"] = json!(true);
    }
    phone.send(command);
    let (mut stream, start) = request(listener, "POST /v1/login ").await;
    let url = format!("https://connect.elevenex.app/auth/start/{}", "u".repeat(43));
    reply(&mut stream, &json!({"url":url})).await;
    let code = phone.phase("signing-in")["code"].clone();
    assert!(phone.next("browser")["url"] == url);
    (code, start["id"].clone())
}

fn visibility(phone: &Phone, code: &Value, visible: bool) {
    phone.send(json!({"type":"login-visible","code":code,"visible":visible}));
}

async fn challenge(relay: &Relay, listener: &TcpListener) -> (Login, watch::Sender<bool>) {
    let (sender, receiver) = watch::channel(false);
    let start = Login::begin_viewer(relay, "google", "Phone", Some(receiver));
    let serve = async {
        let (mut stream, _) = request(listener, "POST /v1/login ").await;
        let url = format!("https://connect.elevenex.app/auth/start/{}", "u".repeat(43));
        reply(&mut stream, &json!({"url":url})).await;
    };
    let (login, ()) = tokio::join!(start, serve);
    (login.unwrap(), sender)
}

#[tokio::test]
async fn background_time_counts_against_the_original_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay = Relay::local(listener.local_addr().unwrap().port());
    let (login, sender) = challenge(&relay, &listener).await;
    pause();
    let claim = login.claim_viewer(&relay);
    tokio::pin!(claim);
    assert!(futures_util::poll!(&mut claim).is_pending());
    advance(Duration::from_secs(599)).await;
    assert!(futures_util::poll!(&mut claim).is_pending());
    advance(Duration::from_secs(2)).await;
    sender.send_replace(true);
    assert!(matches!(claim.await, Err(LoginIssue::Expired)));
    resume();
    assert!(timeout(Duration::from_millis(100), listener.accept()).await.is_err());
}

#[tokio::test]
async fn slow_authenticated_list_finishes_on_the_original_request() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let relay = Relay::local(listener.local_addr().unwrap().port());
    let (login, sender) = challenge(&relay, &listener).await;
    let id = login.id().to_owned();
    sender.send_replace(true);
    let serve = async {
        let (mut claim, _) = request(&listener, "POST /v1/claim ").await;
        reply(&mut claim, &json!({"account":"google:123","token":"t".repeat(43)})).await;
        let (mut list, _) = request(&listener, "GET /v1/devices ").await;
        pause();
        advance(Duration::from_secs(20)).await;
        resume();
        reply(
            &mut list,
            &json!({"account":"google:123","devices":[
                {"id":id,"name":"Phone","pending":false,"online":false,"grant":null}
            ]}),
        )
        .await;
    };
    let (viewer, ()) =
        timeout(Duration::from_secs(40), async { tokio::join!(login.claim_viewer(&relay), serve) })
            .await
            .unwrap();
    assert!(viewer.unwrap().confirmed());
}

#[tokio::test]
async fn browser_return_gates_pending_polls_and_only_the_directory_retries() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = tempfile::tempdir().unwrap();
    let phone = Phone::local(profile.path(), listener.local_addr().unwrap().port(), None);
    phone.phase("signed-out");
    let (old, _) = begin(&listener, &phone, true).await;
    phone.send(json!({"type":"sign-out"}));
    assert!(phone.phase("signed-out").get("loginIssue").is_none());
    let (code, id) = begin(&listener, &phone, true).await;
    visibility(&phone, &old, true);
    phone.send(json!({"type":"refresh"}));
    let quiet = || async {
        assert!(timeout(Duration::from_millis(2100), listener.accept()).await.is_err());
    };
    quiet().await;
    visibility(&phone, &code, true);
    let (mut first, claim) = request(&listener, "POST /v1/claim ").await;
    visibility(&phone, &code, true);
    visibility(&phone, &code, false);
    reply(&mut first, &json!({"pending":true})).await;
    quiet().await;
    visibility(&phone, &code, true);
    let (mut second, again) = request(&listener, "POST /v1/claim ").await;
    assert!(again == claim);
    visibility(&phone, &code, false);
    visibility(&phone, &code, true);
    reply(&mut second, &json!({"account":"google:123","token":"t".repeat(43)})).await;
    // Drop a partially received authenticated list. A repeat claim here would
    // lose the already-redeemed ticket.
    let (mut lost, _) = request(&listener, "GET /v1/devices ").await;
    lost.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{").await.unwrap();
    drop(lost);
    let (mut retry, _) = request(&listener, "GET /v1/devices ").await;
    let root = connect::Identity::new().unwrap();
    let trusted = connect::Identity::new().unwrap().id();
    let grant = root.approve("google:123", &root.id(), None, &trusted).unwrap();
    let rows = json!({"account":"google:123","devices":[
        {"id":trusted,"name":"Desktop","pending":false,"host":"desktop","online":true,"grant":grant},
        {"id":id,"name":"Phone","pending":true,"online":false,"grant":null,"host":null}
    ]});
    reply(&mut retry, &rows).await;
    let store = phone.next("store");
    let viewer = Viewer::restore(store["value"].as_str().unwrap().as_bytes()).unwrap();
    assert_eq!(viewer.session().root, root.id());
    assert!(!viewer.confirmed());
    visibility(&phone, &code, false);
    phone.ack(&store, true);
    phone.phase("offline");
    let _watch = accept_async(listener.accept().await.unwrap().0).await.unwrap();
    let (mut list, _) = request(&listener, "GET /v1/devices ").await;
    reply(&mut list, &rows).await;
    let pending = phone.phase("pending");
    assert!(pending["code"] == viewer.code().unwrap() && pending["code"] != code);
    assert!(pending.get("loginIssue").is_none());
    assert_eq!(pending["devices"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn lost_claim_reply_is_terminal_and_identifiable() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = tempfile::tempdir().unwrap();
    let phone = Phone::local(profile.path(), listener.local_addr().unwrap().port(), None);
    phone.phase("signed-out");
    let (code, _) = begin(&listener, &phone, false).await;
    visibility(&phone, &code, false); // Legacy login ignores all visibility commands.
    drop(request(&listener, "POST /v1/claim ").await);
    let state = phone.phase("signed-out");
    assert_eq!(state["loginIssue"], "claim-network");
    assert!(state.get("code").is_none());
}

async fn refuse(stream: &mut TcpStream, status: u16) {
    let reply =
        format!("HTTP/1.1 {status} private-detail\r\nContent-Length: 14\r\n\r\nprivate-detail");
    stream.write_all(reply.as_bytes()).await.unwrap();
}

fn check_issue(phone: &Phone, issue: &str) {
    let state = phone.phase("signed-out");
    assert_eq!(state["loginIssue"], issue);
    assert!(state["error"].is_string() && !state.to_string().contains("private-detail"));
    assert!(state.get("account").is_none() && state.get("code").is_none());
    assert_eq!(state["devices"], json!([]));
}

#[tokio::test]
async fn terminal_failures_do_not_replay_or_disclose_the_response() {
    let cases = [
        "start",
        "limited",
        "expired",
        "claim-network",
        "claim-refused",
        "claim-format",
        "directory-network",
        "directory-refused",
        "directory-invalid",
    ];
    futures_util::future::join_all(cases.map(|issue| async move {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let profile = tempfile::tempdir().unwrap();
        let phone = Phone::local(profile.path(), listener.local_addr().unwrap().port(), None);
        phone.phase("signed-out");
        if issue == "start" {
            phone.send(
                json!({"type":"sign-in","name":"Phone","provider":"github","waitForBrowser":true}),
            );
            let (mut stream, _) = request(&listener, "POST /v1/login ").await;
            reply(&mut stream, &json!({"url":"private-detail"})).await;
            check_issue(&phone, issue);
            return;
        }
        let (code, id) = begin(&listener, &phone, true).await;
        visibility(&phone, &code, true);
        let (mut claim, _) = request(&listener, "POST /v1/claim ").await;
        match issue {
            "limited" => refuse(&mut claim, 429).await,
            "expired" => refuse(&mut claim, 410).await,
            "claim-network" => drop(claim),
            "claim-refused" => refuse(&mut claim, 403).await,
            "claim-format" => {
                reply(&mut claim, &json!({"pending":true,"token":"t".repeat(43)})).await
            }
            _ => {
                reply(&mut claim, &json!({"account":"google:123","token":"t".repeat(43)})).await;
                let (mut list, _) = request(&listener, "GET /v1/devices ").await;
                match issue {
                    "directory-network" => {
                        drop(list);
                        drop(request(&listener, "GET /v1/devices ").await);
                    }
                    "directory-refused" => refuse(&mut list, 401).await,
                    _ => {
                        let signer = connect::Identity::new().unwrap();
                        // Genuine signature over a different account.
                        let grant = signer
                            .approve("github:123", &signer.id(), None, id.as_str().unwrap())
                            .unwrap();
                        let rows = json!({"account":"google:123","devices":[
                            {"id":id,"name":"Phone","pending":false,"online":false,"grant":grant}
                        ]});
                        reply(&mut list, &rows).await;
                    }
                }
                let (mut revoke, body) = request(&listener, "POST /v1/revoke ").await;
                assert!(body["id"] == id);
                reply(&mut revoke, &json!({})).await;
            }
        }
        check_issue(&phone, issue);
        visibility(&phone, &code, true);
        phone.send(json!({"type":"refresh"}));
        check_issue(&phone, issue);
        assert!(timeout(Duration::from_millis(100), listener.accept()).await.is_err());
    }))
    .await;
}

#[tokio::test]
async fn confirmation_during_resume_refresh_still_requires_approval() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let profile = tempfile::tempdir().unwrap();
    let (saved, id) = restored();
    let mut saved: Value = serde_json::from_str(&saved).unwrap();
    let root = connect::Identity::new().unwrap().id();
    saved["session"]["root"] = json!(root);
    saved["confirmed"] = json!(false);
    let phone = Phone::local(
        profile.path(),
        listener.local_addr().unwrap().port(),
        Some(&saved.to_string()),
    );
    phone.phase("offline");
    let _watch = accept_async(listener.accept().await.unwrap().0).await.unwrap();
    let rows = json!({"account":"github:123","devices":[
        {"id":root,"name":"Desktop","pending":false,"host":"desktop","online":true},
        {"id":id,"name":"Phone","pending":true,"online":false}
    ]});
    let (mut first, _) = request(&listener, "GET /v1/devices ").await;
    reply(&mut first, &rows).await;
    let pending = phone.phase("pending");
    phone.send(json!({"type":"refresh"}));
    let (mut slow, _) = request(&listener, "GET /v1/devices ").await;
    phone.send(json!({"type":"confirm","code":"wrong"}));
    assert!(phone.phase("pending")["error"].is_string());
    phone.send(json!({"type":"confirm","code":pending["code"]}));
    let write = phone.next("store");
    phone.ack(&write, true);
    phone.send(json!({"type":"open","id":root}));
    phone.next("closed");
    reply(&mut slow, &rows).await;
    let state = phone.phase("pending");
    assert_eq!(state["confirmed"], true);
    assert_eq!(state["devices"].as_array().unwrap().len(), 1);
    phone.send(json!({"type":"open","id":root}));
    phone.next("closed");
}
