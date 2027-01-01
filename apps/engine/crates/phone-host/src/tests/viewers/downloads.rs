use super::*;
use base64::{Engine, prelude::BASE64_STANDARD};

const TOKEN: &str = "20234567-89ab-4def-b012-3456789abcde";
const FLOW: &str = "30234567-89ab-4def-b012-3456789abcde";
fn page() -> Value {
    json!({"taskId":4,"revision":3,"privacy":"content-withheld","ports":[],"active":ID,
        "phoneDownload":1,"picking":false,"tabs":[{"id":ID,"title":"Test","url":"https://later.test/",
        "driver":"you","generation":2,"loading":false,"ready":true,"canGoBack":false,"waiting":false,
        "workflows":[{"id":FLOW,"kind":"download","name":"report.exe","status":"ready"}]}]})
}
fn layout() -> Value {
    json!({"id":1,"method":"layout","body":{"height":640,"width":320,"visible":true,"interactive":true,"pixelRatio":1,"sequence":1}})
}
fn inspect() -> Value {
    json!({"id":2,"method":"inspectDownload","body":{"tabId":ID,"generation":2,"requestId":FLOW}})
}
fn details(size: usize) -> Value {
    json!({"id":2,"result":{"kind":"inspect","token":TOKEN,"size":size,"name":"report.exe","origin":"https://original.test"}})
}
fn save(review: &Value, operation: &str) -> Value {
    json!({"id":3,"method":"saveDownload","body":{"reviewId":review,"operation":operation}})
}
async fn send<S: Duplex>(ws: &mut WebSocketStream<S>, v: Value) {
    ws.send(Message::text(v.to_string())).await.unwrap();
}
async fn receive<S: Duplex>(ws: &mut WebSocketStream<S>) -> Value {
    let m = timeout(Duration::from_secs(3), ws.next()).await.unwrap().unwrap().unwrap();
    serde_json::from_slice(&m.into_data()).unwrap()
}
async fn review(
    p: &Phone,
    scope: &str,
    size: usize,
) -> (WebSocketStream<TcpStream>, BrowserPeer, Value) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    *p.engine.browser_peer.lock() = Some(tx);
    let mut web = p.viewer(scope, &format!("{PAGE}/stream")).await;
    let mut peer = rx.await.unwrap();
    send(&mut web, layout()).await;
    assert_eq!(receive(&mut peer).await, layout());
    send(&mut peer, json!({"id":1,"result":page()})).await;
    assert_eq!(receive(&mut web).await["result"]["phoneDownload"], 1);
    send(&mut web, inspect()).await;
    assert_eq!(
        receive(&mut peer).await,
        json!({"id":2,"method":"download","body":{
        "tabId":ID,"generation":2,"requestId":FLOW,"part":{"kind":"inspect"}}})
    );
    send(&mut peer, details(size)).await;
    let reply = receive(&mut web).await;
    let review = reply["result"]["reviewId"].clone();
    assert_ne!(validate::id(&review).unwrap(), TOKEN);
    assert_eq!(
        reply,
        json!({"id":2,"result":{"reviewId":review,"size":size,"name":"report.exe","origin":"https://original.test"}})
    );
    (web, peer, review)
}
async fn offered(exports: &NativeExports) -> Value {
    timeout(Duration::from_secs(3), async {
        loop {
            if let Some(event) = exports.take_event() {
                return serde_json::to_value(event).unwrap();
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn only_the_native_reader_sees_the_verified_bytes_and_replacement_revokes_the_claim() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "download").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let lease = p.call("POST", "/phone/open", Some(json!({})), 200).await;
    assert_eq!(lease["phoneExports"], 1);
    let scope = lease["scope"]["id"].as_str().unwrap();
    let size = 49153;
    let (mut web, mut peer, review) = review(&p, scope, size).await;
    assert!(exports.take_event().is_none());
    send(&mut web, save(&review, ID)).await;
    assert_eq!(
        receive(&mut web).await,
        json!({"id":3,"result":{"requestId":ID,"status":"preparing"}})
    );
    for (n, offset, len) in [(3, 0, 49152), (4, 49152, 1)] {
        assert_eq!(
            receive(&mut peer).await,
            json!({"id":n,"method":"download","body":{
            "tabId":ID,"generation":2,"requestId":FLOW,"token":TOKEN,"part":{"kind":"read","offset":offset}}})
        );
        assert!(exports.take_event().is_none());
        send(
            &mut peer,
            json!({"id":n,"result":{"kind":"read","token":TOKEN,"offset":offset,"size":size,
            "data":BASE64_STANDARD.encode(vec![0xff;len])}}),
        )
        .await;
    }
    let offer = offered(&exports).await;
    assert_eq!(
        offer["source"],
        json!({"kind":"download","taskId":4,"origin":"https://original.test"})
    );
    assert_eq!(offer["label"], "report.exe");
    assert_eq!(offer["basename"], "download-4.bin");
    let claim = offer["claimId"].as_str().unwrap().to_owned();
    assert!(exports.send(ExportCommand::ExportClaim { claim_id: claim.clone() }));
    assert_eq!(offered(&exports).await["event"], "claimed");
    assert!(exports.send(ExportCommand::ExportRead { claim_id: claim.clone(), offset: 0 }));
    assert_eq!(offered(&exports).await["base64"], BASE64_STANDARD.encode(vec![0xff; size]));
    send(&mut web, json!({"id":686,"method":"state"})).await;
    assert_eq!(receive(&mut peer).await, json!({"id":686,"method":"state"}));
    send(&mut peer, json!({"id":686,"result":page()})).await;
    let state = receive(&mut web).await;
    assert_eq!(state["id"], 686);
    assert_eq!(state["result"]["tabs"][0]["workflows"][0]["id"], FLOW);
    let _next = p.viewer(scope, &format!("{PAGE}/stream")).await;
    assert_eq!(offered(&exports).await["status"], "unknown");
    assert!(
        !exports.send(ExportCommand::ExportFinish {
            claim_id: claim,
            outcome: exports::Outcome::Saved
        })
    );
    p.close().await;
}

#[tokio::test]
async fn fail_closed_on_unavailable_authority_and_hostile_download_receipts() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "download").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let input = |v: &mut browser::Browser, msg| v.phone_message(msg, &p.host.state, &scope, 4);
    let setup = |state: Value| {
        let mut v = browser::Browser::default();
        input(&mut v, layout()).unwrap();
        v.engine_message(&json!({"id":1,"result":state}).to_string(), 4, &scope).unwrap();
        v
    };
    let mut old = page();
    old.as_object_mut().unwrap().remove("phoneDownload");
    let mut inactive = page();
    inactive["active"] = Value::Null;
    let mut agent = page();
    agent["tabs"][0]["driver"] = json!("agent");
    for state in [old, inactive, agent] {
        assert!(input(&mut setup(state), inspect()).is_err());
    }
    for method in ["transfer", "download", "webauthn"] {
        assert!(input(&mut setup(page()), json!({"id":2,"method":method,"body":{}})).is_err());
    }
    let mut two = page();
    two["tabs"][0]["workflows"]
        .as_array_mut()
        .unwrap()
        .insert(0, json!({"kind":"download","id":ID,"name":"other.txt","status":"receiving"}));
    let mut v = setup(two);
    assert_eq!(input(&mut v, inspect()).unwrap().1["body"]["requestId"], FLOW);
    let mut hidden = layout();
    hidden["body"]["interactive"] = json!(false);
    let mut unpresented = browser::Browser::default();
    input(&mut unpresented, hidden).unwrap();
    unpresented.engine_message(&json!({"id":1,"result":page()}).to_string(), 4, &scope).unwrap();
    assert!(input(&mut unpresented, inspect()).is_err());
    for (field, bad) in [
        ("size", json!(33554433)),
        ("size", json!(-1)),
        ("size", Value::Null),
        ("origin", json!("https://example.test/secret")),
        ("origin", json!("https://u@host")),
        ("name", json!("other.txt")),
        ("token", json!("other")),
        ("extra", json!(true)),
    ] {
        let mut v = setup(page());
        input(&mut v, inspect()).unwrap();
        let mut bad_receipt = details(1);
        bad_receipt["result"][field] = bad;
        assert!(v.engine_message(&bad_receipt.to_string(), 4, &scope).is_err());
    }
    let checked = |size| {
        let mut v = setup(page());
        input(&mut v, inspect()).unwrap();
        let mut response = details(size);
        response["result"]["origin"] = Value::Null;
        let reply = v.engine_message(&response.to_string(), 4, &scope).unwrap().unwrap();
        assert_eq!(reply["result"]["origin"], Value::Null);
        (v, reply["result"]["reviewId"].clone())
    };
    let (mut zero, review) = checked(0);
    assert!(input(&mut zero, save(&review, ID)).is_err());
    let (mut wrong, _) = checked(1);
    assert!(input(&mut wrong, save(&json!(TOKEN), ID)).is_err());
    let (mut v, review) = checked(1);
    let mut changed = page();
    changed["tabs"][0]["generation"] = json!(3);
    v.engine_message(&json!({"event":"state","state":changed}).to_string(), 4, &scope).unwrap();
    assert!(input(&mut v, save(&review, ID)).is_err());
    let (mut v, review) = checked(1);
    let operation = uuid().unwrap();
    input(&mut v, save(&review, &operation)).unwrap();
    assert!(v.next_read().is_some());
    assert!(
        v.engine_message(&json!({"id":3,"failed":true}).to_string(), 4, &scope).unwrap().is_none()
    );
    assert_eq!(
        p.call(
            "POST",
            &format!("/phone/{scope}/exports/status"),
            Some(json!({"requestId":operation})),
            200
        )
        .await["status"],
        "failed"
    );
    let (mut v, review) = checked(1);
    input(&mut v, save(&review, &uuid().unwrap())).unwrap();
    assert!(v.next_read().is_some());
    let mut changed = page();
    changed["tabs"][0]["driver"] = json!("agent");
    v.engine_message(&json!({"event":"state","state":changed}).to_string(), 4, &scope).unwrap();
    assert!(v.next_read().is_none());
    assert!(exports.take_event().is_none());
    for (field, value) in [
        ("offset", json!(1)),
        ("size", json!(2)),
        ("token", json!(ID)),
        ("data", json!("eB==")),
        ("kind", json!("inspect")),
        ("data", json!("eA")),
        ("data", json!("eAA=")),
        ("extra", json!(true)),
        ("duplicate", json!(true)),
    ] {
        let (mut v, review) = checked(1);
        input(&mut v, save(&review, &uuid().unwrap())).unwrap();
        assert!(v.next_read().is_some());
        let mut receipt = json!({"id":3,"result":{"kind":"read","token":TOKEN,"offset":0,"size":1,"data":"eA=="}});
        let raw = if field == "duplicate" {
            receipt.to_string().replace("\"offset\":0", "\"offset\":1,\"offset\":0")
        } else {
            receipt["result"][field] = value;
            receipt.to_string()
        };
        assert!(v.engine_message(&raw, 4, &scope).is_err());
        assert!(exports.take_event().is_none());
    }
    p.close().await;
}

#[tokio::test]
async fn cancelled_read_cannot_reenter_or_remove_the_site_workflow() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "download").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let (mut web, mut peer, review) = review(&p, &scope, 1).await;
    send(&mut web, save(&review, ID)).await;
    receive(&mut web).await;
    assert_eq!(receive(&mut peer).await["id"], 3);
    let path = format!("/phone/{scope}/exports/cancel");
    assert_eq!(
        p.call("POST", &path, Some(json!({"requestId":ID})), 200).await["status"],
        "cancelled"
    );
    send(
        &mut peer,
        json!({"id":3,"result":{"kind":"read","token":TOKEN,"offset":0,"size":1,"data":"eA=="}}),
    )
    .await;
    send(&mut web, json!({"id":686,"method":"state"})).await;
    assert_eq!(receive(&mut peer).await["method"], "state");
    assert!(exports.take_event().is_none());
    p.close().await;
}
