use super::*;
fn number(v: &Value, min: f64, max: f64) -> Result<()> {
    check(v.as_f64().is_some_and(|n| (min..=max).contains(&n)))
}
pub fn url(v: &Value) -> Result<()> {
    let s = text(v, 2048)?;
    check(!s.contains('\\') && !s.chars().any(|c| c.is_control() || c.is_whitespace()))?;
    let (scheme, rest) = s.split_once("://").ok_or(Invalid)?;
    check(matches!(scheme, "http" | "https"))?;
    let host = rest.split(['/', '?', '#']).next().ok_or(Invalid)?;
    check(!host.contains(['@', '%']) && !host.ends_with(':'))?;
    let authority = host.parse::<http::uri::Authority>().map_err(|_| Invalid)?;
    check(
        !authority.host().is_empty()
            && (host == authority.host() || authority.port_u16().is_some()),
    )
}
fn command(b: &Value) -> Result<()> {
    let kind = text(&b["kind"], 32)?;
    match kind {
        "dismiss-attention" | "new-tab" => keys(b, "kind")?,
        "open" => {
            keys(b, "kind url")?;
            url(&b["url"])?;
        }
        "pick" | "feedback" => {
            keys(b, if kind == "pick" { "kind enabled visual" } else { "kind enabled" })?;
            flag(&b["enabled"])?;
            check(b.get("visual").is_none_or(|s| s == 1))?;
        }
        "agent-request-complete" | "agent-request-cancel" | "agent-request-pick" => {
            keys(
                b,
                if kind == "agent-request-pick" {
                    "kind requestId visual"
                } else {
                    "kind requestId"
                },
            )?;
            id(&b["requestId"])?;
            check(b.get("visual").is_none_or(|s| s == 1))?;
        }
        _ => {
            id(&b["tabId"])?;
            match kind {
                "cancel-workflow" => {
                    keys(b, "kind tabId requestId")?;
                    id(&b["requestId"])?;
                }
                "dialog-response" => {
                    keys(b, "kind tabId requestId accept text")?;
                    id(&b["requestId"])?;
                    flag(&b["accept"])?;
                    text(&b["text"], 4096)?;
                }
                "move-tab" => {
                    keys(b, "kind tabId beforeTabId")?;
                    if b.get("beforeTabId") != Some(&Value::Null) {
                        id(&b["beforeTabId"])?;
                    }
                }
                "handoff" => {
                    keys(b, "kind tabId sessionId")?;
                    positive(&b["sessionId"])?;
                }
                "navigate" => {
                    keys(b, "kind tabId url")?;
                    url(&b["url"])?;
                }
                "width" => {
                    keys(b, "kind tabId width")?;
                    one(&b["width"], "phone full")?;
                }
                "theme" => {
                    keys(b, "kind tabId theme")?;
                    one(&b["theme"], "light dark system")?;
                }
                "network" => {
                    keys(b, "kind tabId slow")?;
                    flag(&b["slow"])?;
                }
                "select" | "close" | "back" | "forward" | "reload" | "recover" | "takeover"
                | "focus" => keys(b, "kind tabId")?,
                _ => return Err(Forbidden),
            }
        }
    }
    Ok(())
}
fn event(b: &Value) -> Result<usize> {
    let kind = text(&b["kind"], 32)?;
    match kind {
        "release" | "pointer-exit" => keys(b, "kind")?,
        "pointer-unlock" | "pointer-relative" => {
            if kind == "pointer-unlock" {
                keys(b, "kind pointerLockEpoch")?;
            } else {
                keys(b, "kind deltaX deltaY buttons modifiers pointerLockEpoch")?;
                integer(&b["buttons"], 0, 31)?;
                integer(&b["modifiers"], 0, 15)?;
                for k in ["deltaX", "deltaY"] {
                    number(&b[k], -10000., 10000.)?;
                }
            }
            if let Some(e) = b.get("pointerLockEpoch") {
                positive(e)?;
            }
        }
        "text" => {
            keys(b, "kind text")?;
            text(&b["text"], 65536)?;
        }
        "composition" => {
            keys(b, "kind text selectionStart selectionEnd")?;
            let n = text(&b["text"], 4096)?.encode_utf16().count() as u64;
            let start = integer(&b["selectionStart"], 0, n)?;
            integer(&b["selectionEnd"], start, n)?;
        }
        "edit" => {
            keys(b, "kind operation")?;
            one(&b["operation"], "undo redo")?;
        }
        "clipboard" => {
            keys(b, "kind operation")?;
            one(&b["operation"], "copy cut paste selectAll")?;
        }
        "key" => {
            keys(b, "kind type key code keyCode modifiers text")?;
            one(&b["type"], "down up")?;
            for k in ["key", "code"] {
                text(&b[k], 80)?;
            }
            integer(&b["keyCode"], 0, 255)?;
            integer(&b["modifiers"], 0, 15)?;
            if let Some(s) = b.get("text") {
                check(b["type"] == "down")?;
                text(s, 65536)?;
            }
        }
        "wheel" | "pointer" => {
            for k in ["x", "y"] {
                number(&b[k], 0., 16384.)?;
            }
            integer(&b["modifiers"], 0, 15)?;
            if kind == "wheel" {
                keys(b, "kind x y deltaX deltaY modifiers")?;
                for k in ["deltaX", "deltaY"] {
                    number(&b[k], -10000., 10000.)?;
                }
            } else {
                keys(b, "kind type x y button buttons clicks modifiers")?;
                one(&b["type"], "down up move")?;
                one(&b["button"], "left right middle none")?;
                integer(&b["buttons"], 0, 31)?;
                integer(&b["clicks"], 0, 3)?;
            }
        }
        _ => return Err(Invalid),
    }
    Ok(b["text"].as_str().map_or(0, |s| s.encode_utf16().count()))
}
pub fn validate(method: &str, b: &Value) -> Result<()> {
    match method {
        "command" => command(b)?,
        "layout" => {
            keys(
                b,
                "tabId detached width height visible interactive pixelRatio colorScheme sequence",
            )?;
            if b.get("tabId").is_some() || b.get("detached").is_some() {
                id(&b["tabId"])?;
            }
            if let Some(v) = b.get("detached") {
                flag(v)?;
            }
            integer(&b["width"], 100, 2560)?;
            integer(&b["height"], 100, 1600)?;
            flag(&b["visible"])?;
            flag(&b["interactive"])?;
            count(&b["sequence"])?;
            number(&b["pixelRatio"], 1., 2.)?;
            if let Some(s) = b.get("colorScheme") {
                one(s, "dark light")?;
            }
        }
        "frame" => {
            keys(b, "tabId after")?;
            id(&b["tabId"])?;
            count(&b["after"])?;
        }
        "input" => {
            keys(b, "tabId generation input")?;
            id(&b["tabId"])?;
            positive(&b["generation"])?;
            let input = &b["input"];
            if input["kind"] == "batch" {
                keys(input, "kind events")?;
                let events = input["events"]
                    .as_array()
                    .filter(|a| (1..=32).contains(&a.len()))
                    .ok_or(Invalid)?;
                let mut total = 0;
                for e in events {
                    check(e["kind"] != "clipboard" && e["kind"] != "release")?;
                    total += event(e)?;
                    check(total <= 65536)?;
                }
            } else {
                event(input)?;
            }
        }
        _ => return Err(Forbidden),
    }
    Ok(())
}
