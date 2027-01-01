use super::*;
use base64::{Engine, prelude::BASE64_STANDARD};

fn report(kind: &str, content: &str) -> Value {
    json!({"artefact":{"taskId":4,"id":"pinned","revision":7,"entry":true,"format":kind,
        "title":"\u{202e}Notes\u{2069}","folder":[],"parts":[],"bytes":content.len(),
        "publishedAt":"2026-01-01T00:00:00.000Z","sessionId":null},"content":content})
}
fn start(id: &str) -> Value {
    json!({"taskId":4,"artefactId":"pinned","revision":7,"requestId":id})
}
fn operation(id: &str) -> Option<Value> {
    Some(json!({"requestId":id}))
}
fn event(exports: &NativeExports) -> Value {
    serde_json::to_value(exports.take_event().unwrap()).unwrap()
}
fn send(exports: &NativeExports, cmd: Value) -> bool {
    serde_json::from_value(cmd).is_ok_and(|cmd| exports.send(cmd))
}

#[tokio::test]
async fn requires_opt_in_proof_origin_and_exact_positive_revision_before_one_engine_read() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    p.launch().await;
    let scope = p.open().await;
    let path = format!("/phone/{scope}/exports");
    p.call("POST", &path, Some(start(ID)), 403).await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    let before = p.engine.calls.lock().len();
    for req in [
        p.request("POST", &path)
            .header("origin", format!("http://{}", p.address))
            .header("x-elevenex-phone", "1"),
        p.request("POST", &path)
            .header("x-elevenex-document", &p.doc)
            .header("x-elevenex-phone", "1"),
        p.api("POST", &format!("{path}?revision=1")),
    ] {
        assert_eq!(p.send(req, Some(start(ID))).await.status(), 403);
    }
    p.call("GET", &path, None, 403).await;
    p.call("POST", &path, Some(json!({"content":"x".repeat(1024)})), 413).await;
    p.call("POST", &path, Some(json!({"taskId":4,"artefactId":"pinned","requestId":ID})), 400)
        .await;
    for (field, value) in [
        ("content", json!("abc")),
        ("url", json!("https://example.test")),
        ("path", json!("/tmp/a")),
        ("taskId", json!(0)),
        ("taskId", json!(validate::SAFE + 1)),
        ("artefactId", json!("../a")),
        ("revision", json!("latest")),
        ("revision", json!(0)),
        ("revision", json!(-1)),
        ("revision", json!(1.5)),
        ("requestId", json!("not-id")),
        ("requestId", json!("0".repeat(36))),
    ] {
        let mut bad = start(ID);
        bad[field] = value;
        p.call("POST", &path, Some(bad), 400).await;
    }
    assert_eq!(p.engine.calls.lock().len(), before);
    for (key, value) in
        [("revision", json!(8)), ("id", json!("wrong")), ("taskId", json!(9)), ("bytes", json!(55))]
    {
        let mut bad = report("text", "x");
        bad["artefact"][key] = value;
        *p.engine.report.lock() = Some(bad);
        p.call("POST", &path, Some(start(&uuid().unwrap())), 503).await;
    }
    let mut bundle = report("text", "x");
    bundle["bundle"] = json!({});
    let mut image = report("image", "data:image/png;base64,YWJj");
    image["artefact"]["bytes"] = json!(3);
    for (bad, status) in [
        (bundle, 503),
        (image, 403),
        (report("html", "<script>"), 403),
        (report("chart", "{}"), 503),
        (report("markdown", &"x".repeat(MIB / 2 + 1)), 503),
    ] {
        *p.engine.report.lock() = Some(bad);
        p.call("POST", &path, Some(start(&uuid().unwrap())), status).await;
    }
    assert!(exports.take_event().is_none());
    assert!(p.engine.calls.lock()[before..].iter().all(|c| c.path
        == "/api/desktop-workspace/tasks/4/artefacts/pinned?revision=7"
        && c.method == "GET"
        && c.body.is_null()
        && !c.headers.contains_key("x-elevenex-document")
        && !c.headers.contains_key("x-elevenex-client-token")));
    p.close().await;
}

#[tokio::test]
async fn cancel_during_read_releases_reservation_and_never_offers_a_late_result() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let path = format!("/phone/{scope}/exports");
    let pending = p.call("POST", &path, Some(start(ID)), 200);
    let cancel = async {
        timeout(Duration::from_secs(3), p.engine.report_waiting.notified()).await.unwrap();
        let status = p.call("POST", &format!("{path}/status"), operation(ID), 200).await;
        assert_eq!(status["status"], "preparing");
        p.call("POST", &path, Some(start(&uuid().unwrap())), 429).await;
        p.call("POST", &format!("{path}/cancel"), operation(ID), 200).await
    };
    let (ack, cancelled) = tokio::join!(pending, cancel);
    assert_eq!(ack, json!({"requestId":ID,"status":"cancelled"}));
    assert_eq!(ack, cancelled);
    *p.engine.report.lock() = Some(report("text", "late"));
    p.engine.report_release.notify_one();
    p.call("POST", &path, Some(start(ID)), 429).await;
    assert!(exports.take_event().is_none());
    p.close().await;
}

#[tokio::test]
async fn sequential_one_use_chunks_are_byte_exact_and_only_native() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let path = format!("/phone/{scope}/exports");
    let chart = r#"{ "type": "bar", "labels":["X"], "series":[{"label":"A","values":[7]}] }"#;
    let markdown =
        format!("{}\u{1f4dd}\r\n{}", "a".repeat(192 * 1024 - 1), "b".repeat(320 * 1024 - 5));
    assert_eq!(markdown.len(), MIB / 2);
    for (kind, content) in
        [("markdown", markdown.as_str()), ("chart", chart), ("text", "\u{feff}hello\r\n")]
    {
        let id = uuid().unwrap();
        *p.engine.report.lock() = Some(report(kind, content));
        let ack = p.call("POST", &path, Some(start(&id)), 202).await;
        assert_eq!(ack, json!({"requestId":id,"status":"pending"}));
        p.call("POST", &path, Some(start(ID)), 429).await;
        let offer = event(&exports);
        let claim = &offer["claimId"];
        assert!(validate::hex(claim.as_str().unwrap(), 64));
        assert_eq!(
            offer,
            json!({"event":"offer","claimId":claim,"machineId":"trusted-machine",
            "port":p.address.split_once(':').unwrap().1.parse::<u16>().unwrap(),"scopeId":scope,
            "source":{"kind":"artefact","taskId":4,"artefactId":"pinned","revision":7},
            "total":content.len(),"mime":"text/plain","basename":"report-pinned-r7.txt","label":"Notes"})
        );
        let read = |offset: usize| json!({"type":"export-read","claimId":claim,"offset":offset});
        let accept = json!({"type":"export-claim","claimId":claim});
        let finish = json!({"type":"export-finish","claimId":claim,"outcome":"saved"});
        assert!(!send(&exports, read(0)));
        assert!(!send(&exports, json!({"type":"export-claim","claimId":"a".repeat(64)})));
        assert!(send(&exports, accept.clone()));
        assert!(!send(&exports, accept));
        assert!(!send(&exports, read(0)));
        assert_eq!(
            event(&exports),
            json!({"event":"claimed","claimId":claim,"total":content.len()})
        );
        assert!(!send(&exports, finish.clone()));
        assert!(!send(
            &exports,
            json!({"type":"export-read","claimId":claim,"offset":0,"limit":999999})
        ));
        let mut actual = vec![];
        while actual.len() < content.len() {
            let offset = actual.len();
            assert!(!send(&exports, read(offset + 1)));
            assert!(send(&exports, read(offset)));
            assert!(!send(&exports, read(offset + 192 * 1024)));
            assert!(!send(&exports, finish.clone()));
            let chunk = event(&exports);
            assert_eq!(chunk["offset"], offset);
            assert_eq!(chunk["total"], content.len());
            assert_eq!(chunk["claimId"], *claim);
            let bytes = BASE64_STANDARD.decode(chunk["base64"].as_str().unwrap()).unwrap();
            assert_eq!(bytes.len(), (content.len() - offset).min(192 * 1024));
            actual.extend(bytes);
            assert!(!send(&exports, read(offset)));
        }
        assert_eq!(actual, content.as_bytes());
        assert!(!send(&exports, read(actual.len())));
        assert!(send(&exports, finish.clone()));
        assert!(!send(&exports, finish));
        assert_eq!(event(&exports)["status"], "saved");
        for op in ["status", "cancel"] {
            assert_eq!(
                p.call("POST", &format!("{path}/{op}"), operation(&id), 200).await,
                json!({"requestId":id,"status":"saved"})
            );
        }
        p.call("POST", &path, Some(start(&id)), 429).await;
    }
    p.close().await;
}

fn download() -> VerifiedDownload {
    VerifiedDownload {
        label: "a\nb\u{061c}\u{2067}c".into(),
        origin: Some("https://example.test:8443".into()),
        bytes: Box::new([0, 255, 1]),
    }
}
#[tokio::test]
async fn verified_download_selection_binds_viewer_scope_expiry_and_shutdown() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let viewer = CancellationToken::new();
    let select = |s: &str| p.host.select_download(s, 4, &uuid().unwrap(), viewer.clone());
    for origin in [
        "data:,content",
        "https://user@example.test",
        "https://example.test/a",
        "https://x?q=1",
        "https://x#y",
    ] {
        assert!(
            !select(&scope)
                .unwrap()
                .offer_verified(VerifiedDownload { origin: Some(origin.into()), ..download() })
        );
    }
    assert!(!select(&scope).unwrap().offer_verified(VerifiedDownload {
        bytes: vec![0; DownloadSelection::LIMIT + 1].into_boxed_slice(),
        ..download()
    }));
    let stale = select(&scope).unwrap();
    assert!(select(&scope).is_none());
    let next = p.open().await;
    assert!(select(&scope).is_none());
    let fresh = select(&next).unwrap();
    assert!(!stale.offer_verified(download()));
    assert!(fresh.offer_verified(download()));
    let offer = event(&exports);
    assert_eq!(
        offer["source"],
        json!({"kind":"download","taskId":4,"origin":"https://example.test:8443"})
    );
    assert_eq!(offer["label"], "abc");
    assert_eq!(offer["basename"], "download-4.bin");
    let claim = &offer["claimId"];
    assert!(send(&exports, json!({"type":"export-claim","claimId":claim})));
    assert_eq!(event(&exports)["event"], "claimed");
    assert!(send(&exports, json!({"type":"export-read","claimId":claim,"offset":0})));
    viewer.cancel();
    assert_eq!(event(&exports)["status"], "cancelled");
    assert!(exports.take_event().is_none());
    assert!(select(&next).is_none());
    let select =
        || p.host.select_download(&next, 4, &uuid().unwrap(), CancellationToken::new()).unwrap();
    assert!(select().offer_verified(download()));
    let expiring = event(&exports);
    assert_ne!(expiring["claimId"], *claim);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(181)).await;
    assert_eq!(event(&exports)["status"], "expired");
    assert!(!send(&exports, json!({"type":"export-claim","claimId":expiring["claimId"]})));
    tokio::time::resume();
    assert!(select().offer_verified(download()));
    p.authority.cancel();
    assert!(exports.take_event().is_none());
    p.close().await;
}

#[tokio::test]
async fn ownership_loss_retires_offers_and_queued_chunks_without_changing_parent_authority() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    let lost = CancellationToken::new();
    let link = lost.clone();
    let exports = p.host.enable_exports(move || !link.is_cancelled(), || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let offer = |scope: &str| {
        assert!(
            p.host
                .select_download(scope, 4, &uuid().unwrap(), CancellationToken::new())
                .unwrap()
                .offer_verified(download())
        );
        event(&exports)["claimId"].clone()
    };
    let declined = offer(&scope);
    let cancel = json!({"type":"export-cancel","claimId":declined});
    assert!(send(&exports, cancel.clone()));
    assert!(!send(&exports, cancel));
    assert_eq!(event(&exports)["status"], "cancelled");
    let prepare_read = |claim: &Value| {
        assert!(send(&exports, json!({"type":"export-claim","claimId":claim})));
        assert_eq!(event(&exports)["event"], "claimed");
        assert!(send(&exports, json!({"type":"export-read","claimId":claim,"offset":0})));
    };
    let original = offer(&scope);
    prepare_read(&original);
    let next = p.open().await;
    assert_eq!(event(&exports)["status"], "cancelled");
    assert!(exports.take_event().is_none());
    let current = offer(&next);
    assert!(!send(&exports, json!({"type":"export-claim","claimId":original})));
    prepare_read(&current);
    lost.cancel();
    assert!(exports.take_event().is_none());
    assert!(!send(&exports, json!({"type":"export-cancel","claimId":current})));
    p.close().await;
    assert!(!p.authority.is_cancelled());
}

#[tokio::test]
async fn cancellation_is_operation_specific_and_never_promises_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let mut p = Phone::start(&dir, "a").await;
    let exports = p.host.enable_exports(|| true, || {}).unwrap();
    p.launch().await;
    let scope = p.open().await;
    let path = format!("/phone/{scope}/exports");
    let cancel = format!("{path}/cancel");
    let selection = p.host.select_download(&scope, 4, ID, CancellationToken::new()).unwrap();
    assert_eq!(p.call("POST", &cancel, operation(ID), 200).await["status"], "cancelled");
    selection.cancelled().await;
    assert!(!selection.offer_verified(download()));
    let id = uuid().unwrap();
    let selection = p.host.select_download(&scope, 4, &id, CancellationToken::new()).unwrap();
    assert!(selection.offer_verified(download()));
    assert_eq!(p.call("POST", &cancel, operation(ID), 200).await["status"], "cancelled");
    let offer = event(&exports);
    let claim = &offer["claimId"];
    assert!(send(&exports, json!({"type":"export-claim","claimId":claim})));
    assert_eq!(event(&exports)["event"], "claimed");
    assert!(send(&exports, json!({"type":"export-read","claimId":claim,"offset":0})));
    assert_eq!(event(&exports)["base64"], "AP8B");
    assert_eq!(p.call("POST", &cancel, operation(&id), 200).await["status"], "unknown");
    assert_eq!(event(&exports)["status"], "unknown");
    assert!(!send(&exports, json!({"type":"export-finish","claimId":claim,"outcome":"saved"})));
    *p.engine.report.lock() = Some(report("text", "abc"));
    p.call("POST", &path, Some(start(&uuid().unwrap())), 202).await;
    p.call("POST", "/phone/logout", Some(json!({})), 204).await;
    assert!(exports.take_event().is_none());
    p.close().await;
}
