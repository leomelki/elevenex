//! A `claude` that follows a script, for tests of everything the real one does
//! too rarely, too quickly or not on request.
//!
//! `FAKE_CLAUDE` names a JSON file:
//!
//! - `answers`: what to answer to a kind of request, instead of the usual;
//! - `refuse`: requests answered with this error;
//! - `silent`: requests not answered;
//! - `linger`: stay when stdin closes;
//! - `beat`: append to `<script>.beat` as long as it is alive;
//! - `steps`: in order, `{"wait": …}` for a message with at least these fields,
//!   `{"say": …}` to print one, `{"sleep": ms}`, `{"exit": code, "stderr": …}`.
//!
//! In messages `$request` is the id of the last request waited for, and
//! `$prompt1`, `$prompt2` … are the ids of prompts in the order they came.
//! Arguments and everything received are appended to `<script>.log`.

// A broken script should fail the test loudly.
#![allow(clippy::expect_used)]

use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Write, stdin, stdout},
    process::exit,
    sync::{Arc, Condvar, Mutex},
    time::Duration,
};

#[derive(Default)]
struct Received {
    messages: Vec<Value>,
    prompts: Vec<String>,
}
type Inbox = Arc<(Mutex<Received>, Condvar)>;

fn main() {
    let path = std::env::var("FAKE_CLAUDE").expect("FAKE_CLAUDE names the script");
    let script = std::fs::read_to_string(&path).expect("the script can be read");
    let script: Value = serde_json::from_str(&script).expect("the script is JSON");
    let log = File::options().create(true).append(true).open(format!("{path}.log"));
    let mut log = log.expect("the log can be written");
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    writeln!(log, "{}", json!({ "arguments": arguments })).expect("the log can be written");

    let inbox = Inbox::default();
    std::thread::spawn({
        let (script, inbox) = (script.clone(), inbox.clone());
        move || receive(&script, &inbox, log)
    });
    if script["beat"] == true {
        std::thread::spawn(move || {
            loop {
                let beat = File::options().create(true).append(true).open(format!("{path}.beat"));
                beat.and_then(|mut beat| beat.write_all(b".")).expect("the beat can be written");
                std::thread::sleep(Duration::from_millis(20));
            }
        });
    }
    play(&script, &inbox);
    loop {
        std::thread::park();
    }
}

fn receive(script: &Value, inbox: &Inbox, mut log: File) {
    for line in stdin().lines() {
        let Ok(line) = line else { break };
        writeln!(log, "{line}").expect("the log can be written");
        let message: Value = serde_json::from_str(&line).expect("every line is JSON");
        if let Some(subtype) = message["request"]["subtype"].as_str() {
            answer(script, subtype, &message);
        }
        let (received, arrived) = &**inbox;
        let mut received = received.lock().expect("no thread panicked");
        if message["type"] == "user" {
            received.prompts.push(message["uuid"].as_str().unwrap_or_default().to_owned());
        }
        received.messages.push(message);
        arrived.notify_all();
    }
    if script["linger"] != true {
        exit(0);
    }
}

fn answer(script: &Value, subtype: &str, message: &Value) {
    let listed = |list: &Value| list.as_array().is_some_and(|list| list.contains(&json!(subtype)));
    if listed(&script["silent"]) {
        return;
    }
    let id = &message["request_id"];
    let response = match script["refuse"].get(subtype) {
        Some(error) => json!({ "subtype": "error", "request_id": id, "error": error }),
        None => {
            let answer = script["answers"].get(subtype).cloned();
            let answer = answer.unwrap_or_else(|| usual(subtype, &message["request"]));
            json!({ "subtype": "success", "request_id": id, "response": answer })
        }
    };
    say(&json!({ "type": "control_response", "response": response }));
}

fn usual(subtype: &str, request: &Value) -> Value {
    match subtype {
        "initialize" => json!({
            "models": [
                { "value": "default", "resolvedModel": "claude-opus", "displayName": "Default" },
                { "value": "haiku", "resolvedModel": "claude-haiku", "displayName": "Haiku",
                  "supportsEffort": true, "supportedEffortLevels": ["low", "high"] },
            ],
            "commands": [{ "name": "compact", "description": "Shorten", "argumentHint": "",
                           "builtin": true },
                         { "name": "deploy", "description": "Ship", "argumentHint": "<to>" }],
            "account": { "apiProvider": "firstParty", "subscriptionType": "Claude Max" },
            "claude_code_version": "2.1.356",
            "current_permission_mode": "default",
        }),
        "set_model" => json!({
            "model": format!("claude-{}", request["model"].as_str().unwrap_or("opus")),
        }),
        "get_settings" => json!({
            "effective": { "model": "haiku" }, "applied": { "effort": "high" },
        }),
        "get_context_usage" => json!({ "totalTokens": 1000, "maxTokens": 200_000 }),
        "get_usage" => json!({ "rate_limits_available": false }),
        "interrupt" => json!({ "still_queued": [] }),
        "background_tasks" => json!({ "backgrounded": true }),
        _ => json!({}),
    }
}

fn play(script: &Value, inbox: &Inbox) {
    let (mut next, mut request) = (0, Value::Null);
    for step in script["steps"].as_array().into_iter().flatten() {
        if let Some(wanted) = step.get("wait") {
            let (received, arrived) = &**inbox;
            let mut received = received.lock().expect("no thread panicked");
            loop {
                let found = received.messages[next..].iter().position(|m| includes(m, wanted));
                if let Some(found) = found {
                    next += found + 1;
                    request = received.messages[next - 1]["request_id"].clone();
                    break;
                }
                received = arrived.wait(received).expect("no thread panicked");
            }
        } else if let Some(message) = step.get("say") {
            let mut message = message.clone();
            let prompts = inbox.0.lock().expect("no thread panicked").prompts.clone();
            fill(&mut message, &request, &prompts);
            say(&message);
        } else if let Some(time) = step["sleep"].as_u64() {
            std::thread::sleep(Duration::from_millis(time));
        } else if let Some(code) = step["exit"].as_i64() {
            eprint!("{}", step["stderr"].as_str().unwrap_or_default());
            exit(i32::try_from(code).unwrap_or(1));
        } else {
            panic!("not a step: {step}");
        }
    }
}

/// Whether `message` has everything `wanted` has.
fn includes(message: &Value, wanted: &Value) -> bool {
    match wanted {
        Value::Object(fields) => fields.iter().all(|(key, value)| includes(&message[key], value)),
        _ => message == wanted,
    }
}

fn fill(value: &mut Value, request: &Value, prompts: &[String]) {
    match value {
        Value::String(text) if text == "$request" => *value = request.clone(),
        Value::String(text) => {
            for (index, prompt) in prompts.iter().enumerate() {
                *text = text.replace(&format!("$prompt{}", index + 1), prompt);
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|value| fill(value, request, prompts)),
        Value::Object(fields) => {
            fields.values_mut().for_each(|value| fill(value, request, prompts))
        }
        _ => {}
    }
}

fn say(message: &Value) {
    let mut out = stdout().lock();
    // A string is printed as it is, to test what is not JSON.
    let line = message.as_str().map_or_else(|| message.to_string(), str::to_owned);
    if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
        exit(0);
    }
}
