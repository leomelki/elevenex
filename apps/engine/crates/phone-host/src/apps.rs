use super::{validate::*, *};

pub fn run(v: &mut Value, t: u64) -> Result<()> {
    project(
        v,
        "id taskId sessionId name command folder state problem detail exitCode window createdAt endedAt",
    )?;
    check(v["taskId"] == t)?;
    id(&v["id"])?;
    if !v["sessionId"].is_null() {
        positive(&v["sessionId"])?;
    }
    text(&v["name"], 200)?;
    text(&v["createdAt"], 40)?;
    let args = list(&mut v["command"], 256)?;
    check(!args.is_empty())?;
    for a in args {
        text(a, 32768)?;
    }
    one(&v["state"], "asking starting running stopping exited stopped declined failed lost")?;
    if one(&v["problem"],"missing-helper windows-session windows-capture macos-session macos-screen-recording macos-accessibility macos-desktop-connection linux-display-tools").is_err(){v["problem"]=Value::Null;}
    for (k, n) in [("detail", 4096), ("folder", 4096), ("endedAt", 40)] {
        if !v[k].is_null() {
            text(&v[k], n)?;
        }
    }
    if !v["window"].is_null() {
        flag(&v["window"])?;
    }
    if !v["exitCode"].is_null() {
        check(v["exitCode"].as_i64().is_some_and(|n| i32::try_from(n).is_ok()))?;
    }
    Ok(())
}
pub fn input(v: &Value) -> Result<()> {
    if let Some(n) = v.get("seen") {
        keys(v, "seen")?;
        integer(n, 0, u32::MAX.into())?;
        return Ok(());
    }
    if v["release"] == true {
        return keys(v, "release");
    }
    keys(v, "scene input")?;
    integer(&v["scene"], 0, u32::MAX.into())?;
    let b = &v["input"];
    match one(&b["kind"], "key text move up down wheel")? {
        "key" => {
            keys(b, "kind code down letter")?;
            flag(&b["down"])?;
            for s in [Some(text(&b["code"], 32)?), b.get("letter").map(|v| text(v, 1)).transpose()?]
                .into_iter()
                .flatten()
            {
                check(!s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric()))?;
            }
        }
        "text" => {
            keys(b, "kind text")?;
            let s = text(&b["text"], 1024)?;
            check(!s.is_empty() && s.len() <= 1024 && !s.contains(['\r', '\n', '\0']))?;
        }
        kind => {
            for k in ["x", "y"] {
                integer(&b[k], 0, 65535)?;
            }
            match kind {
                "move" => keys(b, "kind x y")?,
                "wheel" => {
                    keys(b, "kind x y deltaX deltaY")?;
                    for k in ["deltaX", "deltaY"] {
                        check(b[k].as_i64().is_some_and(|n| (-4096..=4096).contains(&n)))?;
                    }
                }
                _ => {
                    keys(b, "kind x y button")?;
                    integer(&b["button"], 0, 2)?;
                }
            }
        }
    }
    Ok(())
}
pub fn picture(bytes: &[u8]) -> Result<()> {
    check(bytes.len() > 13)?;
    let w = u16::from_be_bytes([bytes[8], bytes[9]]) as usize;
    let h = u16::from_be_bytes([bytes[10], bytes[11]]) as usize;
    check(
        (16..=2560).contains(&w)
            && (16..=2560).contains(&h)
            && w * h <= 4_194_304
            && bytes[12] <= 1,
    )
}
pub fn shown(v: Value) -> Result<Value> {
    if let Some(why) = v.get("refused") {
        return Ok(json!({"refused":one(why,"unavailable permission foreground window")?}));
    }
    let sight = one(&v["sight"], "starting live waiting locked ended failed")?;
    if !v["detail"].is_null() {
        text(&v["detail"], 2048)?;
    }
    Ok(json!({"sight":sight,"detail":v["detail"]}))
}
