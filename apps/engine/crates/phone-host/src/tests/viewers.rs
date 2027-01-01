use super::*;
mod downloads;

#[test]
fn chooser_restricts_parts_and_receipts() {
    let mut viewer = browser::Browser::default();
    let request = |n, part: Value| {
        let mut b = json!({"tabId": ID, "generation": 2, "requestId": ID,
            "origin":"https://localhost:3000", "part":part});
        if part["kind"] != "check" {
            b["token"] = json!(ID);
        }
        json!({"id":n,"method":"chooser","body":b})
    };
    for (i, part) in [
        json!({"kind":"check"}),
        json!({"kind":"verify"}),
        json!({"kind":"upload-start","files":[{"name":"a.txt","size":1}]}),
        json!({"kind":"upload-chunk","data":"eA==","offset":0,"index":0}),
        json!({"kind":"upload-finish"}),
    ]
    .into_iter()
    .enumerate()
    {
        let n = i + 1;
        viewer.request(&request(n, part.clone())).unwrap();
        let reply = json!({"id":n,"result":{"kind":part["kind"],"token":ID}});
        assert_eq!(viewer.response(reply.clone(), 4, "scope").unwrap(), Some(reply));
    }
    for part in [
        json!({"kind":"download-read","offset":0}),
        json!({"kind":"upload-start","files":[{"name":"../a","size":1}]}),
        json!({"kind":"upload-start","files":[{"name":"a","size":33554432},{"name":"b","size":1}]}),
        json!({"kind":"upload-chunk","data":"eB==","offset":0,"index":0}),
        json!({"kind":"upload-finish","path":"x"}),
    ] {
        assert!(viewer.request(&request(6, part)).is_err());
    }
    let last = request(6, json!({"kind":"upload-finish"}));
    for (key, value) in [
        ("origin", "http://user@localhost"),
        ("origin", "http://host/path"),
        ("origin", "null"),
        ("selector", "input"),
        ("token", ""),
    ] {
        let mut bad = last.clone();
        bad["body"][key] = json!(value);
        assert!(viewer.request(&bad).is_err());
    }
    viewer.request(&last).unwrap();
    assert!(
        viewer
            .response(
                json!({"id":6,"result":{"kind":"upload-finish","token":ID,"secret":true}}),
                4,
                "scope"
            )
            .is_err()
    );
}

impl Phone {
    async fn ws(
        &self,
        scope: &str,
        path: &str,
        proof: &str,
        origin: &str,
    ) -> std::result::Result<WebSocketStream<TcpStream>, StatusCode> {
        let mut req =
            format!("ws://{}/phone/{scope}/{path}", self.address).into_client_request().unwrap();
        let h = req.headers_mut();
        h.insert("user-agent", USER_AGENT_SUFFIX.parse().unwrap());
        h.insert("origin", origin.parse().unwrap());
        h.insert("sec-websocket-protocol", proof.parse().unwrap());
        let client = TcpStream::connect(&self.address).await.unwrap();
        match client_async(req, client).await {
            Ok((socket, res)) => {
                assert_eq!(res.headers()["sec-websocket-protocol"], proof);
                Ok(socket)
            }
            Err(tokio_tungstenite::tungstenite::Error::Http(res)) => Err(res.status()),
            Err(_) => panic!("missing handshake reply"),
        }
    }
    async fn viewer(&self, scope: &str, path: &str) -> WebSocketStream<TcpStream> {
        self.ws(scope, path, &format!("elevenex.{}", self.doc), &format!("http://{}", self.address))
            .await
            .unwrap()
    }
}
async fn packet(ws: &mut WebSocketStream<TcpStream>, v: Value) -> Message {
    ws.send(Message::text(v.to_string())).await.unwrap();
    timeout(Duration::from_secs(3), ws.next()).await.unwrap().unwrap().unwrap()
}

#[tokio::test]
async fn viewer_protocol_typed_frames_and_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let proof = format!("elevenex.{}", p.doc);
    let origin = format!("http://{}", p.address);
    let path = format!("{TASK}/terminals/2/view?after=9&generation={ID}");
    for (url, protocol, origin) in [
        (path.clone(), proof.clone(), "http://localhost".to_owned()),
        (path.clone(), format!("{proof}, chat"), origin.clone()),
        (path.clone(), format!("elevenex.{}", p.launch.header_value), origin.clone()),
        (format!("{TASK}/terminals/2/view?port=22"), proof.clone(), origin.clone()),
        (format!("{PAGE}/jobs"), proof.clone(), origin.clone()),
    ] {
        assert!(p.ws(&scope, &url, &protocol, &origin).await.is_err());
    }
    assert_eq!(p.engine.calls.lock().len(), 1);
    let mut term = p.viewer(&scope, &path).await;
    let row = packet(&mut term, json!({"type":"input","sequence":1,"data":"ls"})).await.into_data();
    let n = u32::from_le_bytes(row[..4].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&row[4..4 + n]).unwrap();
    assert_eq!(header["row"]["terminalId"], 2);
    assert!(!header.to_string().contains("owner"));
    let mut app = p.viewer(&scope, &format!("{TASK}/apps/{ID}/view")).await;
    let sight =
        packet(&mut app, json!({"scene":1,"input":{"kind":"down","x":1,"y":2,"button":0}})).await;
    let sight: Value = serde_json::from_str(sight.to_text().unwrap()).unwrap();
    assert_eq!(sight, json!({"sight":"live","detail":null}));
    let mut page = p.viewer(&scope, &format!("{PAGE}/stream")).await;
    let state = packet(&mut page, json!({"id":1,"method":"state"})).await;
    let state: Value = serde_json::from_str(state.to_text().unwrap()).unwrap();
    assert_eq!(state["result"]["scopeId"], scope);
    assert!(!state.to_string().contains("webAuthn"));
    page.send(Message::text(
        json!({"id":2,"method":"command","body":{"kind":"outside","tabId":ID}}).to_string(),
    ))
    .await
    .unwrap();
    assert!(!matches!(
        timeout(Duration::from_secs(2), page.next()).await.unwrap(),
        Some(Ok(Message::Text(_)))
    ));
    assert_eq!(p.engine.inputs.lock().len(), 3);
    p.open().await;
    for ws in [&mut term, &mut app] {
        assert!(!matches!(
            timeout(Duration::from_secs(2), ws.next()).await.unwrap(),
            Some(Ok(Message::Text(_) | Message::Binary(_)))
        ));
    }
    p.authority.cancel();
    p.host.ended().await;
    p.close().await;
    assert!(TcpStream::connect(&p.address).await.is_err());
    let calls = p.engine.calls.lock();
    assert!(calls.iter().any(|c| c.path == format!("/{path}")));
    for c in calls.iter().filter(|c| c.headers.contains_key("upgrade")) {
        assert!(
            !c.headers.contains_key("sec-websocket-protocol")
                && !c.headers.contains_key("origin")
                && !c.headers.contains_key("x-elevenex-client-token")
        );
    }
}

#[test]
fn phone_withholds_unsolicited_picks_and_agent_selections() {
    let mut value = json!({
        "taskId":4,"revision":1,"privacy":"content-withheld","ports":[],"active":ID,
        "picking":false,"picked":{"snapshot":"private"},"pickerMessage":"private",
        "tabs":[{"id":ID,"title":"Test","url":"","driver":"you","generation":1,
            "loading":false,"ready":true,"canGoBack":false,"waiting":false,"target":"private"}],
        "agentRequests":[{"id":ID,"tabId":ID,"sessionId":1,"message":"Help","kind":"element",
            "status":"pending","selection":{"snapshot":"private"}}]
    });
    browser::state(&mut value, 4, "lease").unwrap();
    assert_eq!(value["picking"], true);
    assert!(value["picked"].is_null());
    assert!(!value.to_string().contains("private"));
}

#[test]
fn stale_frames_and_privileged_browser_commands() {
    let mut browser = browser::Browser::default();
    let frame = json!({"id":1,"method":"frame","body":{"tabId":ID,"after":3}});
    browser.request(&frame).unwrap();
    assert!(browser.request(&frame).is_err());
    browser.request(&json!({"id":2,"method":"cancel","body":1})).unwrap();
    let head = json!({"id":1,"sequence":4,"width":500,"height":600}).to_string();
    let bytes = [&(head.len() as u32).to_be_bytes()[..], head.as_bytes(), b"jpeg"].concat();
    assert!(!browser.picture(&bytes).unwrap());
    for command in [
        json!({"kind":"new-tab","location":"local"}),
        json!({"kind":"pick","enabled":true,"visual":1}),
        json!({"kind":"agent-request-pick","requestId":ID}),
        json!({"kind":"choose-files","tabId":ID,"requestId":ID}),
        json!({"kind":"open","url":"file:///tmp/"}),
        json!({"kind":"open","url":"http://user:pass@localhost/"}),
    ] {
        assert!(browser.request(&json!({"id":3,"method":"command","body":command})).is_err());
    }
    browser.request(&json!({"id":3,"method":"input","body":{"tabId":ID,"generation":1,"input":{"kind":"text","text":"hello"}}})).unwrap();
    assert!(apps::input(&json!({"scene":1,"input":{"kind":"text","text":"abc\n"}})).is_err());
    assert!(
        terminal::input(&json!({"type":"input","sequence":1,"data":"☀","binary":true})).is_err()
    );
    assert!(terminal::frame(Bytes::from_static(&[255, 255, 255, 255]), 4, 2).is_err());
}

#[tokio::test]
async fn native_resources_owner_and_workspace_only_logout() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let base = format!("/phone/{scope}");
    let files = format!("{base}/api/code-workspaces/4");
    let digest = "a".repeat(64);
    for path in ["/.Git/config", "/src//a", "/../file", "/src/file:ads", "/src\\.git", "/src/\0"] {
        p.call("POST", &format!("{files}/read"), Some(json!({"identity":digest,"path":path})), 400)
            .await;
    }
    let create = format!("{base}/{TASK}/terminals");
    p.call("POST", &create, Some(json!({"owner":ID})), 400).await;
    p.call("POST", &create, Some(json!({"size":{"cols":900,"rows":24}})), 400).await;
    p.call("POST", &format!("{base}/{TASK}/apps/{ID}"), Some(json!({"type":"start"})), 400).await;
    p.call("GET", &format!("{base}/{TASK}/artefacts/notes?revision=0"), None, 400).await;
    assert_eq!(p.engine.calls.lock().len(), 1);
    p.call("GET", &files, None, 503).await;
    let read = p
        .call(
            "POST",
            &format!("{files}/read"),
            Some(json!({"identity":digest,"path":"/src/a"})),
            200,
        )
        .await;
    assert_eq!(read, json!({"revision":digest,"content":"SGk="}));
    let write = p
        .call(
            "POST",
            &format!("{files}/write"),
            Some(json!({"identity":digest,"path":"/src/a","revision":digest,"content":"SGk="})),
            200,
        )
        .await;
    assert_eq!(write["revision"], "c".repeat(64));
    let row = p.call("POST", &create, Some(json!({"integration":true})), 200).await;
    assert!(row.get("owner").is_none());
    let app = p.call("GET", &format!("{base}/{TASK}/apps"), None, 200).await;
    assert_eq!(app, json!({"apps":[]}));
    let doc = p.call("GET", &format!("{base}/{TASK}/artefacts/notes?revision=2"), None, 200).await;
    assert_eq!(doc["content"], "<b>x</b>");
    assert!(doc["artefact"].get("files").is_none());
    let page = p.call("GET", &format!("{base}/{PAGE}/initial"), None, 200).await;
    assert_eq!(page["scopeId"], scope);
    assert!(page.get("webAuthnRequest").is_none());
    p.call("POST", &format!("{base}/close"), Some(json!({})), 204).await;
    p.call("GET", &files, None, 409).await;
    p.call("POST", "/phone/logout", Some(json!({})), 204).await;
    timeout(Duration::from_secs(2), p.host.ended()).await.unwrap();
    assert!(!p.authority.is_cancelled());
    p.close().await;
    let calls = p.engine.calls.lock();
    let owner =
        validate::id(&calls.iter().find(|c| c.path.ends_with("/terminals")).unwrap().body["owner"])
            .unwrap();
    assert_eq!(
        calls
            .iter()
            .filter(|c| c.method == "DELETE"
                && c.path == format!("/api/desktop-workspace/terminal-owners/{owner}"))
            .count(),
        1
    );
    assert!(
        calls.iter().all(|c| !c.headers.contains_key("origin")
            && !c.headers.contains_key("x-elevenex-client-scope"))
    );
}

#[tokio::test]
async fn renew_then_revoke_both_overlapping_grants() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(661)).await;
    tokio::time::resume();
    timeout(Duration::from_secs(3), async {
        while p.engine.calls.lock().len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    p.call("GET", &format!("/phone/{scope}/api/info"), None, 200).await;
    p.close().await;
    let calls = p.engine.calls.lock();
    assert_eq!(calls[1].body, calls[0].body);
    assert_eq!(
        calls.iter().find(|c| c.path.ends_with("/info")).unwrap().headers["x-elevenex-client-token"],
        format!("{:064x}", 2)
    );
    for n in [1, 2] {
        assert!(
            calls.iter().any(|c| c.method == "DELETE"
                && c.headers["x-elevenex-client-token"] == format!("{n:064x}"))
        );
    }
}
