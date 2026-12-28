use crate::world::World;
use serde_json::{Value, json};
use session::SettingsChange;

async fn unrestricted(world: &World) {
    let mode = Some("bypassPermissions".to_owned());
    let change = SettingsChange { permission_mode: mode, ..SettingsChange::default() };
    world.sessions.configure(world.me, change, None).await.unwrap();
}

fn output(page: &Value) -> &str {
    page["output"].as_str().unwrap_or_else(|| panic!("{page}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_runs_once_and_says_how_it_ended() {
    let world = World::new().await;
    unrestricted(&world).await;
    // `sort` asks for input on every system, and ends when there is no more.
    let quick = json!({ "requestId": "one two", "argv": ["git", "rev-parse", "--is-inside-work-tree"],
                        "waitSeconds": 40 });
    let done = world.call("run_terminal", quick.clone()).await;
    assert_eq!((&done["state"], &done["exitCode"]), (&json!("exited"), &json!(0)), "{done}");
    assert!(output(&done).contains("true"));
    let handle = done["terminal"].as_str().unwrap();
    assert_eq!(done["link"], format!("[Open terminal](elevenex-terminal:{handle})"));
    assert_eq!(world.call("run_terminal", quick).await["terminal"], done["terminal"]);
    let listed = world.call("list_terminals", json!({ "requestId": "one two" })).await;
    assert_eq!(listed["terminals"][0]["terminal"], done["terminal"]);
    let closed =
        world.call("stop_terminal", json!({ "terminal": done["terminal"], "close": true })).await;
    assert_eq!(closed["state"], "exited");
    let kept = world.call("read_terminal", json!({ "terminal": done["terminal"] })).await;
    assert!(output(&kept).contains("true") && kept["outputExpired"] == true, "{kept}");

    let both = json!({ "requestId": "3", "command": "x", "shell": true });
    assert_eq!(world.refused("run_terminal", both).await.0, "invalid-arguments");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_can_be_talked_to_and_stopped() {
    let world = World::new().await;
    unrestricted(&world).await;
    let run = json!({ "requestId": "cat", "argv": ["git", "hash-object", "--stdin-paths"],
                      "waitSeconds": 0, "title": "Hashes" });
    let started = world.call("run_terminal", run).await;
    assert_eq!(started["state"], "running", "{started}");
    let terminal = &started["terminal"];
    let line = json!({ "requestId": "l1", "terminal": terminal, "text": "a.txt", "submit": true,
                       "waitSeconds": 30 });
    let answered = world.call("write_terminal", line.clone()).await;
    let hash = world.git(&world.dir.join("repo"), &["hash-object", "a.txt"]);
    assert!(output(&answered).contains(&hash), "{answered}");
    // Repeating it types nothing.
    world.call("write_terminal", line).await;
    let since = json!({ "terminal": terminal, "cursor": answered["cursor"] });
    assert_eq!(output(&world.call("read_terminal", since).await), "");
    let screen = json!({ "terminal": terminal, "view": "screen" });
    assert!(world.call("read_terminal", screen).await["cursorAt"]["row"].is_number());
    let stopped = world.call("stop_terminal", json!({ "terminal": terminal })).await;
    assert_eq!(stopped["state"], "stopped", "{stopped}");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_free_rein_the_person_is_asked() {
    let world = World::new().await;
    let run = json!({ "requestId": "1", "argv": ["git", "--version"], "waitSeconds": 1 });
    let asked = world.call("run_terminal", run).await;
    assert_eq!(asked["state"], "pending_approval", "{asked}");
    let tab = &world.terminals.list(world.task).await.terminals[0];
    let allow = world.terminals.decide(world.task, tab.id, &tab.generation, true);
    allow.await.unwrap();
    let wait = json!({ "terminal": asked["terminal"], "waitFor": "end" });
    let done = world.call("read_terminal", wait).await;
    assert!(output(&done).contains("git version"), "{done}");

    let run = json!({ "requestId": "2", "argv": ["git", "--version"], "waitSeconds": 0 });
    let asked = world.call("run_terminal", run).await;
    let terminals = world.terminals.list(world.task).await.terminals;
    let tab = terminals.iter().find(|tab| tab.generation == asked["terminal"]).unwrap();
    world.terminals.decide(world.task, tab.id, &tab.generation, false).await.unwrap();
    let read = json!({ "terminal": asked["terminal"] });
    assert_eq!(world.refused("read_terminal", read).await.0, "declined");
}
