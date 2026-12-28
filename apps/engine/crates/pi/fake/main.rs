//! Stands in for an agent's CLI in tests. It speaks JSON lines from a script.
//!
//! `FAKE_SCRIPT` names a folder with `1.json`, `2.json`, … for the first,
//! second, … start. A script has `replies`, given whenever a message matches,
//! and `steps`, taken in order. Everything received goes to `<n>.log`.
//!
//! ```json
//! { "replies": [{ "when": { "type": "get_state" }, "send": [{ "id": "$id" }] }],
//!   "steps": [{ "wait": { "type": "prompt" } }, { "send": {} }, { "pause": 20 },
//!             { "print": "not json" }, { "complain": "stderr" }, { "exit": 1 },
//!             { "append": { "to": "a file", "line": {} } }] }
//! ```
//! `"$id"` is the id of the request being answered; in steps, the last one
//! waited for. A reply with `"times": 1` is given once. At the end of its input it
//! leaves, unless the script says `"stubborn": true`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use std::{
    fs::File,
    io::{BufRead, Write},
    path::Path,
    sync::mpsc,
    time::Duration,
};

fn main() {
    let folder = std::env::var("FAKE_SCRIPT").expect("FAKE_SCRIPT is not set");
    let folder = Path::new(&folder);
    let run = (1..).find(|n| File::create_new(folder.join(format!("{n}.log"))).is_ok()).unwrap();
    let mut log = File::options().append(true).open(folder.join(format!("{run}.log"))).unwrap();
    let args: Vec<String> = std::env::args().skip(1).collect();
    writeln!(log, "{}", json!({ "args": args })).unwrap();
    let script = std::fs::read_to_string(folder.join(format!("{run}.json"))).unwrap();
    let script: Value = serde_json::from_str(&script).unwrap();
    let mut replies = script["replies"].as_array().cloned().unwrap_or_default();
    let stubborn = script["stubborn"] == true;

    let (sender, unmatched) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            writeln!(log, "{line}").unwrap();
            let message: Value = serde_json::from_str(&line).unwrap();
            let Some(at) = replies.iter().position(|reply| matches(&message, &reply["when"]))
            else {
                let _ = sender.send(message);
                continue;
            };
            for answer in replies[at]["send"].as_array().unwrap() {
                say(&fill(answer, &message["id"]));
            }
            if replies[at]["times"] == 1 {
                replies.remove(at);
            }
        }
        if !stubborn {
            std::process::exit(0);
        }
    });

    let mut id = Value::Null;
    for step in script["steps"].as_array().cloned().unwrap_or_default() {
        if let Some(wanted) = step.get("wait") {
            loop {
                // The sender lives as long as the process.
                let message = unmatched.recv().unwrap();
                if matches(&message, wanted) {
                    // Answers to our own requests are not requests.
                    let ours = message.get("result").is_some()
                        || message["type"] == "extension_ui_response";
                    if !message["id"].is_null() && !ours {
                        id = message["id"].clone();
                    }
                    break;
                }
            }
        }
        if let Some(message) = step.get("send") {
            say(&fill(message, &id));
        }
        if let Some(text) = step["print"].as_str() {
            println!("{text}");
        }
        if let Some(text) = step["complain"].as_str() {
            eprintln!("{text}");
        }
        if let Some(path) = step["append"]["to"].as_str() {
            let path = Path::new(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut file = File::options().create(true).append(true).open(path).unwrap();
            writeln!(file, "{}", step["append"]["line"]).unwrap();
        }
        if let Some(pause) = step["pause"].as_u64() {
            std::thread::sleep(Duration::from_millis(pause));
        }
        if let Some(code) = step["exit"].as_i64() {
            std::process::exit(code as i32);
        }
    }
    loop {
        std::thread::park();
    }
}

fn say(message: &Value) {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{message}").unwrap();
    out.flush().unwrap();
}

/// Every field of `wanted` is in `message` with the same value.
fn matches(message: &Value, wanted: &Value) -> bool {
    match (message, wanted) {
        (Value::Object(message), Value::Object(wanted)) => {
            wanted.iter().all(|(key, value)| message.get(key).is_some_and(|m| matches(m, value)))
        }
        _ => message == wanted,
    }
}

fn fill(template: &Value, id: &Value) -> Value {
    match template {
        Value::String(text) if text == "$id" => id.clone(),
        Value::Array(items) => items.iter().map(|item| fill(item, id)).collect(),
        Value::Object(map) => {
            map.iter().map(|(key, value)| (key.clone(), fill(value, id))).collect()
        }
        other => other.clone(),
    }
}
