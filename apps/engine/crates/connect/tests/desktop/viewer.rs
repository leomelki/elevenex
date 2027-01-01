//! Real desktop TLS and remote::run, with a disposable engine HTTP peer.
use super::Desktop;
use connect::{Host, Login, REVOKED, Relay, Viewer, comparison};
use futures_util::{SinkExt, StreamExt};
use remote::{Key, Place, Wanted};
use std::time::Duration;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_tungstenite::{accept_async, tungstenite::Message};

impl Desktop {
    async fn command(&mut self, command: &str) {
        self.say(command).await;
        self.hear("ok").await;
    }

    async fn phone(&mut self, relay: &Relay, provider: &str) -> Viewer {
        let login = Login::begin(relay, provider, "Phone").await.unwrap();
        assert_eq!(
            login.url(),
            format!("https://connect.elevenex.app/auth/start/{}", "l".repeat(43))
        );
        assert_eq!(login.code(), comparison(login.id()));
        let viewer = login.claim(relay).await.unwrap();
        Viewer::restore(&viewer.save().unwrap()).unwrap()
    }
}

#[tokio::test]
async fn first_device_and_exact_browser_address() {
    let mut desktop = Desktop::new().await;
    let relay = Relay::local(desktop.port);
    assert!(Login::begin(&relay, "other", "Phone").await.is_err());
    desktop.command("first").await;
    let viewer = desktop.phone(&relay, "google").await;
    assert!(viewer.confirmed());
    assert_eq!(viewer.session().account, "google:123");
    assert_eq!(viewer.session().root, viewer.session().identity.id());
    assert!(!viewer.refresh(&relay).await.unwrap()[0].pending);
    viewer.logout(&relay).await.unwrap();
    assert_eq!(desktop.hear("revoked ").await, viewer.session().identity.id());
    assert!(viewer.save().is_err() && viewer.refresh(&relay).await.is_err());
    desktop.command("bad url").await;
    assert!(Login::begin(&relay, "google", "Phone").await.is_err());
}

#[tokio::test]
async fn both_comparisons_and_signed_management_survive_restart() {
    let mut desktop = Desktop::new().await;
    let relay = Relay::local(desktop.port);
    let viewer = desktop.phone(&relay, "github").await;
    let root = viewer.session().root.clone();
    desktop.say("code").await;
    let code = desktop.hear("code ").await;
    assert_eq!(viewer.code().unwrap(), code);
    assert!(viewer.confirm("wrong").is_err());
    assert!(!viewer.confirmed());
    viewer.confirm(&code).unwrap();
    let viewer = Viewer::restore(&viewer.save().unwrap()).unwrap();
    assert!(viewer.confirmed());
    let pending = viewer.refresh(&relay).await.unwrap();
    assert_eq!(pending.len(), 1);
    assert!(pending[0].local && pending[0].pending && !pending[0].online);
    assert!(viewer.dial(&relay, &root).await.is_err());
    desktop.say("approve").await;
    desktop.command("another").await;
    let devices = viewer.refresh(&relay).await.unwrap();
    assert_eq!(devices.len(), 3);
    assert!(devices.iter().all(|d| d.host.is_none() && !d.online));
    assert!(viewer.dial(&relay, &root).await.is_err());
    let other = devices.iter().find(|d| d.pending).unwrap();
    assert!(viewer.approve(&relay, &other.id, "wrong").await.is_err());
    viewer.approve(&relay, &other.id, &other.code).await.unwrap();
    assert!(viewer.refresh(&relay).await.unwrap().iter().all(|d| !d.pending));
    assert!(viewer.approve(&relay, &other.id, &other.code).await.is_err());
    assert!(viewer.revoke(&relay, &other.id, "wrong").await.is_err());
    viewer.revoke(&relay, &other.id, &other.code).await.unwrap();
    assert_eq!(desktop.hear("revoked ").await, other.id);
    let viewer = Viewer::restore(&viewer.save().unwrap()).unwrap();
    assert_eq!(viewer.refresh(&relay).await.unwrap().len(), 2, "rollback cannot undo revocation");
    viewer.logout(&relay).await.unwrap();
    assert_eq!(desktop.hear("revoked ").await, viewer.session().identity.id());
}

#[tokio::test]
async fn a_valid_chain_with_a_replaced_root_is_refused() {
    let mut desktop = Desktop::new().await;
    let relay = Relay::local(desktop.port);
    let viewer = desktop.phone(&relay, "github").await;
    desktop.say("approve").await;
    desktop.command("replace").await;
    assert!(viewer.refresh(&relay).await.is_err());
    assert!(viewer.dial(&relay, &viewer.session().root).await.is_err());
}

async fn head(stream: &mut (impl AsyncRead + Unpin)) -> String {
    let mut data = Vec::new();
    while !data.ends_with(b"\r\n\r\n") {
        assert!(data.len() < 4096);
        data.push(stream.read_u8().await.unwrap());
    }
    String::from_utf8(data).unwrap()
}

async fn engine_socket(engine: &TcpListener) -> TcpStream {
    let mut stream = engine.accept().await.unwrap().0;
    let request = head(&mut stream).await;
    assert!(request.starts_with("GET /api/server/connection "));
    assert!(request.contains(&format!("x-elevenex-key: {}", "d".repeat(64))));
    stream.write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: elevenex-engine\r\n\r\n").await.unwrap();
    stream
}

async fn trial() {
    let mut desktop = Desktop::new().await;
    let relay = Relay::local(desktop.port);
    let viewer = desktop.phone(&relay, "github").await;
    let host = viewer.session().root.clone();
    let mut watch = relay.watch(viewer.session()).await.unwrap();
    assert!(watch.next().await.unwrap().unwrap().to_text().unwrap().contains("hosting"));
    let bridge = TcpListener::bind("127.0.0.1:0").await.unwrap();
    desktop.say("approve").await;
    desktop.command(&format!("bridge {}", bridge.local_addr().unwrap().port())).await;
    assert_eq!(
        viewer.refresh(&relay).await.unwrap().len(),
        1,
        "remote approval alone is insufficient"
    );
    assert!(viewer.dial(&relay, &host).await.is_err());
    viewer.confirm(&viewer.code().unwrap()).unwrap();
    let devices = viewer.refresh(&relay).await.unwrap();
    assert!(devices.iter().any(|d| d.id == host && d.online && d.host == Some(Host::Desktop)));
    for command in ["wrong host", "wrong viewer"] {
        desktop.command(command).await;
        assert!(viewer.dial(&relay, &host).await.is_err(), "{command}");
    }

    desktop.command("correct").await;
    // Disconnect before bridge readiness. A previous watch's outstanding
    // dial must not return a usable link or leave a transport behind.
    let interrupted = async {
        let (mut abandoned, _) = bridge.accept().await.unwrap();
        viewer.disconnect();
        assert_eq!(abandoned.read(&mut [0]).await.unwrap(), 0);
    };
    let (result, ()) = tokio::join!(viewer.dial(&relay, &host), interrupted);
    assert!(result.is_err());
    assert!(viewer.dial(&relay, &host).await.is_err());
    viewer.refresh(&relay).await.unwrap();

    let engine = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let place = Place::Port(engine.local_addr().unwrap().port());
    let key = Key::new("d".repeat(64)).unwrap();
    let bridge_task = tokio::spawn(async move {
        let (input, output) = bridge.accept().await.unwrap().0.into_split();
        remote::run(input, output, Wanted::Running { place, key }).await;
    });
    let greeting = async {
        let mut control = engine_socket(&engine).await;
        assert!(head(&mut control).await.starts_with("GET /api/server?as=desktop "));
        let version = "a".repeat(40);
        let about =
            serde_json::json!({"protocol":1,"version": version,"background":true,"usage":{}});
        control
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: {about}\n\n"
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        control
    };
    let (link, _control) =
        tokio::join!(async { viewer.dial(&relay, &host).await.unwrap() }, greeting);
    assert_eq!(link.ready().version, "a".repeat(40));
    assert!(link.ready().background);
    let (events, mut server) = tokio::join!(link.open_engine(), engine_socket(&engine));
    let mut events = events.unwrap();
    events.write_all(b"GET /events HTTP/1.1\r\nhost: engine\r\n\r\n").await.unwrap();
    assert!(head(&mut server).await.starts_with("GET /events "));
    server
        .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\n\r\ndata: 1\n\n")
        .await
        .unwrap();
    assert!(head(&mut events).await.contains("text/event-stream"));

    // While SSE is unread, upgrade another channel and exceed the credit
    // window in both directions. The engine's key remains behind the bridge.
    let (web, ws_server) = tokio::join!(link.open_engine(), engine_socket(&engine));
    let (client, peer) = tokio::join!(
        tokio_tungstenite::client_async("ws://engine/events", web.unwrap()),
        accept_async(ws_server)
    );
    let (mut client, mut peer) = (client.unwrap().0, peer.unwrap());
    let payload = Message::binary(vec![42; 1 << 20]);
    let (sent, received) = tokio::join!(client.send(payload.clone()), peer.next());
    sent.unwrap();
    assert_eq!(received.unwrap().unwrap(), payload);
    let (sent, received) = tokio::join!(peer.send(payload.clone()), client.next());
    sent.unwrap();
    assert_eq!(received.unwrap().unwrap(), payload);
    let mut event = [0; 9];
    events.read_exact(&mut event).await.unwrap();
    assert_eq!(&event, b"data: 1\n\n");

    let (http, mut service) = tokio::join!(link.open_engine(), engine_socket(&engine));
    let mut http = http.unwrap();
    http.write_all(
        b"POST /api/desktop-client/sessions HTTP/1.1\r\nhost: engine\r\ncontent-length: 0\r\n\r\n",
    )
    .await
    .unwrap();
    http.shutdown().await.unwrap();
    assert!(head(&mut service).await.starts_with("POST /api/desktop-client/sessions "));
    assert_eq!(service.read(&mut event).await.unwrap(), 0);
    service.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await.unwrap();
    service.shutdown().await.unwrap();
    assert!(head(&mut http).await.contains("204"));
    assert_eq!(http.read(&mut event).await.unwrap(), 0);

    desktop.say("unshare").await;
    assert!(watch.next().await.unwrap().unwrap().to_text().unwrap().contains("changed"));
    viewer.refresh(&relay).await.unwrap();
    link.closed().await;
    assert!(events.read(&mut event).await.is_err());
    assert!(link.open_engine().await.is_err());

    bridge_task.await.unwrap();

    desktop.say("remove").await;
    assert!(watch.next().await.unwrap().unwrap().to_text().unwrap().contains("changed"));
    assert!(viewer.refresh(&relay).await.unwrap_err().has_code(REVOKED));
    assert!(viewer.save().is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn viewer_reaches_the_real_bridge_until_watch_revocation() {
    timeout(Duration::from_secs(30), trial()).await.unwrap();
}
