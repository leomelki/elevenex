//! With `apps/browser-host` as it is delivered and the Chrome of this machine.
//! `node build.mjs` there, then `cargo test -p browser -- --ignored`.

use crate::world::{ME, SECOND, TASK, World, soon};
use base::TaskResource;
use browser::{Packet, Place, Viewer};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    net::TcpListener,
    path::Path,
    process::Command,
    time::Instant,
};

const PAGE: &str = "<title>Shop</title><body style='margin:0'>\
    <button style='width:200px;height:100px' onclick=\"document.title='Bought'\">Buy</button>\
    <a style='display:block;height:100px;background:#eee' download='list.csv' href='data:text/csv,one%0Atwo'>List</a>";

/// A server for one page, on a thread that ends with the test.
fn site() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { return };
            let _ = stream.read(&mut [0; 4096]);
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close";
            let _ = write!(stream, "{head}\r\ncontent-length: {}\r\n\r\n{PAGE}", PAGE.len());
        }
    });
    format!("http://localhost:{}/", address.port())
}

/// Processes whose command line mentions this folder, and their memory in MiB.
fn processes(folder: &Path) -> Vec<(String, u64)> {
    let name = folder.file_name().unwrap().to_str().unwrap();
    let list = if cfg!(windows) {
        let script = format!(
            "Get-CimInstance Win32_Process | ? {{ $_.CommandLine -like '*{name}*' -and $_.Name -ne 'powershell.exe' }} | % {{ \"$($_.Name) $($_.WorkingSetSize)\" }}"
        );
        Command::new("powershell").args(["-NoProfile", "-Command", &script]).output()
    } else {
        let script = format!(
            "ps -axo comm=,rss=,args= | grep '{name}' | grep -v grep | awk '{{print $1, $2 * 1024}}'"
        );
        Command::new("sh").args(["-c", &script]).output()
    };
    let list = String::from_utf8(list.unwrap().stdout).unwrap();
    let read = |line: &str| {
        let (name, size) = line.trim().rsplit_once(' ')?;
        Some((name.to_owned(), size.parse::<u64>().ok()? >> 20))
    };
    list.lines().filter_map(read).collect()
}

/// The other end of a viewer, as the desktop has it.
struct Window {
    viewer: Viewer,
    last: u64,
    state: Value,
    picture: Vec<u8>,
}

impl Window {
    async fn open(world: &World) -> Self {
        let viewer = soon(world.browsers.view(TASK)).await.unwrap();
        Self { viewer, last: 0, state: Value::Null, picture: vec![] }
    }
    async fn hear(&mut self) -> Value {
        match soon(self.viewer.next()).await.expect("the viewer has ended") {
            Packet::Text(text) => {
                let message: Value = serde_json::from_str(&text).unwrap();
                if message["event"] == "state" {
                    self.state = message["state"].clone();
                }
                message
            }
            Packet::Binary(bytes) => {
                let length = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
                self.picture = bytes[4 + length..].to_vec();
                serde_json::from_slice(&bytes[4..4 + length]).unwrap()
            }
        }
    }
    async fn ask(&mut self, method: &str, body: Value) -> Value {
        self.last += 1;
        let message = json!({ "id": self.last, "method": method, "body": body });
        self.viewer.say(&message.to_string()).await.unwrap();
        loop {
            let heard = self.hear().await;
            if heard["id"] == self.last {
                assert!(heard["failed"].is_null(), "{method} {message}");
                return heard;
            }
        }
    }
    fn tab(&self) -> &Value {
        &self.state["tabs"][0]
    }
    async fn until(&mut self, what: impl Fn(&Value) -> bool) {
        while !what(self.tab()) {
            self.hear().await;
        }
    }
    async fn click(&mut self, x: u32, y: u32) {
        let event = |kind: &str, button: &str, held: u32| {
            json!({ "kind": "pointer", "type": kind, "x": x, "y": y, "button": button,
                "buttons": held, "clicks": held, "modifiers": 0 })
        };
        let events = [event("move", "none", 0), event("down", "left", 1), event("up", "left", 0)];
        let input = json!({ "kind": "batch", "events": events });
        let (tab, generation) = (self.tab()["id"].clone(), self.tab()["generation"].clone());
        let body = json!({ "tabId": tab, "generation": generation, "input": input });
        self.ask("input", body).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs apps/browser-host built, and Chrome"]
async fn an_agent_and_a_person_share_a_page() {
    let (world, url) = (World::real(), site());
    let started = Instant::now();
    let code = format!(
        "state.page = await context.newPage(); await state.page.goto('{url}');
         await emitImage(await state.page.screenshot()); return await state.page.title();"
    );
    let outcome = soon(world.run(&code)).await.unwrap();
    println!("first code: {} ms", started.elapsed().as_millis());
    assert!(outcome.failure.is_none(), "{:?}", outcome.failure);
    assert_eq!((outcome.place, outcome.value.as_str()), (Place::Background, Some("Shop")));
    assert!(outcome.pictures[0].bytes.starts_with(b"\x89PNG"));
    let started = Instant::now();
    let again = soon(world.run("return await state.page.title()")).await.unwrap();
    println!("next code: {} ms", started.elapsed().as_millis());
    assert_eq!(again.sandbox, outcome.sandbox);
    let running = processes(world.folder.path());
    println!("running: {} MiB in {running:?}", running.iter().map(|(_, size)| size).sum::<u64>());

    let mut window = Window::open(&world).await;
    let box_ = json!({ "width": 800, "height": 600, "visible": true, "interactive": true, "pixelRatio": 1, "sequence": 1 });
    window.ask("layout", box_).await;
    window.until(|tab| tab["ready"] == true).await;
    let tab = window.tab()["id"].clone();
    let started = Instant::now();
    window.ask("frame", json!({ "tabId": tab, "after": 0 })).await;
    println!("first picture: {} ms", started.elapsed().as_millis());
    assert!(window.picture.starts_with(&[0xff, 0xd8]));
    window.click(50, 50).await;
    window.until(|tab| tab["title"] == "Bought" && tab["driver"] == "you").await;

    // Video, if this machine can encode it.
    let subscription = base::uuid();
    let order = |action: &str, sequence: u64| json!({ "tabId": tab, "subscription": subscription, "action": action, "sequence": sequence });
    window.ask("video", order("start", 0)).await;
    let first = loop {
        let heard = window.hear().await;
        if heard["event"] == "video" || heard["event"] == "video-ended" {
            break heard;
        }
    };
    println!("video: {}", first["event"]);
    window.ask("video", order("stop", 0)).await;

    // A download, in parts.
    window.click(50, 150).await;
    window.until(|tab| tab["workflows"][0]["status"] == "ready").await;
    let request = window.tab()["workflows"][0]["id"].clone();
    let transfer = json!({ "tabId": tab, "requestId": request, "transfer": { "kind": "download-read", "offset": 0 } });
    let part = window.ask("transfer", transfer).await;
    assert_eq!(part["result"]["data"], "b25lCnR3bw==");

    // Finishing the task leaves nothing.
    let started = Instant::now();
    soon(world.browsers.stop(TASK)).await.unwrap();
    println!("closed: {} ms", started.elapsed().as_millis());
    assert_eq!(soon(window.viewer.next()).await, None);
    let left = processes(world.folder.path());
    println!("left: {left:?}");
    assert!(left.iter().all(|(name, _)| name.starts_with("node")), "{left:?}");
    assert!(soon(world.browsers.close(5 * SECOND)).await);
    assert_eq!(processes(world.folder.path()), []);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs apps/browser-host built, and Chrome"]
async fn nothing_outlives_a_host_that_is_killed() {
    let (world, url) = (World::real(), site());
    soon(world.run(&format!("await (await context.newPage()).goto('{url}')"))).await.unwrap();
    // Not by its folder: only Chromium was told that on its command line.
    let kill = async {
        tokio::time::sleep(SECOND / 2).await;
        let name = world.folder.path().file_name().unwrap().to_str().unwrap().to_owned();
        let script = format!(
            "$c = Get-CimInstance Win32_Process | ? {{ $_.CommandLine -like '*{name}*' -and $_.Name -eq 'chrome.exe' }}; $ids = $c.ParentProcessId | sort -Unique; Get-Process -Id $ids | ? Name -eq 'node' | Stop-Process -Force"
        );
        let kill = tokio::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output();
        assert!(kill.await.unwrap().status.success());
    };
    if cfg!(windows) {
        let (outcome, ()) = soon(async {
            tokio::join!(
                world.browsers.run(
                    ME,
                    "await new Promise(done => setTimeout(done, 9000))",
                    15 * SECOND
                ),
                kill
            )
        })
        .await;
        assert!(outcome.unwrap_err().has_code("browser-crashed"));
        tokio::time::sleep(SECOND / 2).await;
        assert_eq!(processes(world.folder.path()), []);
        // The profile is not locked, and the tabs are still known.
        let tabs = "return (await browser.tabs.list()).length";
        assert_eq!(soon(world.run(tabs)).await.unwrap().value, 1);
    }
}
