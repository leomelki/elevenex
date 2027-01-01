use super::{validate::*, *};
use bytes::Bytes;

pub fn create(v: &mut Value, owner: &str) -> Result<()> {
    keys(v, "script integration size")?;
    if let Some(s) = v.get("script") {
        let s = text(s, 1024)?;
        check(!s.is_empty() && !s.contains('\0'))?;
    }
    if let Some(b) = v.get("integration") {
        flag(b)?;
    }
    if let Some(s) = v.get("size") {
        size(s)?;
    }
    v["owner"] = json!(owner);
    Ok(())
}
pub fn action(v: &Value) -> Result<&str> {
    id(&v["generation"])?;
    let kind =
        one(&v["type"], "close interrupt rerun take-keyboard hand-back unshare share decide")?;
    match kind {
        "share" => {
            keys(v, "type generation sessionId typing")?;
            positive(&v["sessionId"])?;
            flag(&v["typing"])?;
        }
        "decide" => {
            keys(v, "type generation allow")?;
            flag(&v["allow"])?;
        }
        _ => keys(v, "type generation")?,
    }
    Ok(kind)
}
fn label(v: &mut Value) -> Result<()> {
    *v = json!(
        text(v, 8192)?
            .chars()
            .filter(|c| !c.is_control()
                && !matches!(*c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
            .collect::<String>()
    );
    Ok(())
}
pub fn row(v: &mut Value, task: u64, terminal: Option<u64>) -> Result<()> {
    project(
        v,
        "id taskId generation title activity status alive cwd currentCwd command exitCode services canRerun integration unread agent",
    )?;
    let n = positive(&v["id"])?;
    check(v["taskId"] == task && terminal.is_none_or(|t| t == n))?;
    v["terminalId"] = json!(n);
    id(&v["generation"])?;
    label(&mut v["title"])?;
    if !v["activity"].is_null() {
        label(&mut v["activity"])?;
    }
    one(&v["status"], "starting idle running serving failed exited")?;
    one(&v["integration"], "pending active disabled unsupported")?;
    for k in ["alive", "canRerun", "unread"] {
        flag(&v[k])?;
    }
    text(&v["cwd"], 32768)?;
    if !v["currentCwd"].is_null() {
        text(&v["currentCwd"], 32768)?;
    }
    if !v["command"].is_null() {
        text(&v["command"], 65536)?;
    }
    if !v["exitCode"].is_null() {
        check(v["exitCode"].as_i64().is_some_and(|n| (-2147483648..=4294967295).contains(&n)))?;
    }
    for service in list(&mut v["services"], 16)? {
        project(service, "port host protocol path")?;
        integer(&service["port"], 1, 65535)?;
        one(&service["protocol"], "http https")?;
        check(
            text(&service["host"], 45)?.parse::<std::net::IpAddr>().is_ok_and(|a| a.is_loopback()),
        )?;
        let path = text(&service["path"], 2048)?;
        check(
            path.starts_with('/')
                && !path.starts_with("//")
                && !path.contains(['\\', '?', '#'])
                && path.bytes().all(|b| b.is_ascii_graphic()),
        )?;
    }
    if !v["agent"].is_null() {
        let a = &mut v["agent"];
        project(a, "handle sessionId state keyboard shared proposal detail")?;
        id(&a["handle"])?;
        positive(&a["sessionId"])?;
        flag(&a["shared"])?;
        one(&a["state"], "asking starting running exited stopped declined failed lost")?;
        one(&a["keyboard"], "person agent")?;
        if !a["proposal"].is_null() {
            text(&a["proposal"], 65536)?;
        }
        if !a["detail"].is_null() {
            label(&mut a["detail"])?;
        }
    }
    Ok(())
}
pub fn rows(v: &mut Value, t: u64) -> Result<()> {
    project(v, "terminals limit windowsBuild scripts")?;
    integer(&v["limit"], 1, 64)?;
    if !v["windowsBuild"].is_null() {
        count(&v["windowsBuild"])?;
    }
    for r in list(&mut v["terminals"], 64)? {
        row(r, t, None)?;
    }
    for s in list(&mut v["scripts"], 1000)? {
        project(s, "name command")?;
        text(&s["name"], 1024)?;
        text(&s["command"], 2048)?;
    }
    Ok(())
}
pub fn input(v: &Value) -> Result<()> {
    match one(&v["type"], "drawn resize focus input")? {
        "drawn" => {
            keys(v, "type at")?;
            count(&v["at"])?;
        }
        "resize" => {
            keys(v, "type size")?;
            size(&v["size"])?;
        }
        "focus" => keys(v, "type")?,
        _ => {
            keys(v, "type sequence data binary")?;
            positive(&v["sequence"])?;
            let s = text(&v["data"], 65536)?;
            check(!s.is_empty() && s.len() <= 65536)?;
            if let Some(b) = v.get("binary") {
                check(!flag(b)? || s.chars().all(|c| c as u32 <= 255))?;
            }
        }
    }
    Ok(())
}
pub fn frame(bytes: Bytes, t: u64, n: u64) -> Result<Bytes> {
    let len = u32::from_le_bytes(bytes.get(..4).ok_or(Invalid)?.try_into().map_err(|_| Invalid)?)
        as usize;
    check(len <= 2 * MIB && len + 4 <= bytes.len())?;
    let mut v: Value = serde_json::from_slice(&bytes[4..4 + len]).map_err(|_| Invalid)?;
    let mut data = &bytes[4 + len..];
    match v["type"].as_str() {
        Some("output" | "snapshot") => {
            let at = count(&v["at"])?;
            size(&v["size"])?;
            if v["type"] == "snapshot" {
                project(&mut v, "type at size")?;
            } else {
                project(&mut v, "type at size prompt commands")?;
                if !v["prompt"].is_null() {
                    count(&v["prompt"])?;
                }
                for pair in list(&mut v["commands"], 32768)? {
                    check(list(pair, 2)?.len() == 2)?;
                    positive(&pair[0])?;
                    integer(&pair[1], at, at + data.len() as u64)?;
                }
            }
        }
        _ => {
            data = &[];
            match v["type"].as_str() {
                Some("row") => {
                    project(&mut v, "type row")?;
                    row(&mut v["row"], t, Some(n))?;
                }
                Some("control") => {
                    project(&mut v, "type writable")?;
                    flag(&v["writable"])?;
                }
                Some("accepted") => {
                    project(&mut v, "type sequence")?;
                    positive(&v["sequence"])?;
                }
                Some("refused") => {
                    project(&mut v, "type sequence code message")?;
                    positive(&v["sequence"])?;
                    text(&v["code"], 80)?;
                    label(&mut v["message"])?;
                }
                Some("closed") => project(&mut v, "type")?,
                _ => return Err(Invalid),
            }
        }
    }
    let head = serde_json::to_vec(&v).map_err(|_| Invalid)?;
    check(head.len() <= 2 * MIB && head.len() + data.len() + 4 <= 5 * MIB)?;
    Ok([&(head.len() as u32).to_le_bytes()[..], &head, data].concat().into())
}
