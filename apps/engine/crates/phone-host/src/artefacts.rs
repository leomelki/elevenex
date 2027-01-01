//! Artefacts, including HTML, leave this boundary only as JSON data.
use super::{validate::*, *};
use std::collections::HashSet;
pub fn name(s: &str) -> Result<()> {
    check(
        (1..=64).contains(&s.len())
            && !s.starts_with('-')
            && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-'),
    )
}
fn label(v: &Value, max: usize) -> Result<()> {
    let s = text(v, max)?;
    check(!s.trim().is_empty() && !s.chars().any(char::is_control))
}
fn metadata(v: &mut Value, t: u64) -> Result<()> {
    project(
        v,
        "taskId id revision title folder entry format bytes publishedAt parts sessionId versionLabel",
    )?;
    check(v["taskId"] == t)?;
    name(text(&v["id"], 64)?)?;
    positive(&v["revision"])?;
    label(&v["title"], 120)?;
    flag(&v["entry"])?;
    for s in list(&mut v["folder"], 5)? {
        label(s, 60)?;
    }
    if !v["sessionId"].is_null() {
        positive(&v["sessionId"])?;
    }
    if let Some(s) = v.get("versionLabel") {
        label(s, 80)?;
    }
    let date = text(&v["publishedAt"], 24)?;
    check(date.len() == 24 && date.parse::<jiff::Timestamp>().is_ok())?;
    let max = match one(&v["format"], "text markdown html image chart")? {
        "html" => 3 * MIB,
        "image" => 2 * MIB,
        _ => MIB / 2,
    };
    integer(&v["bytes"], 1, max as u64)?;
    let mut ids = HashSet::new();
    for p in list(&mut v["parts"], 24)? {
        project(p, "id label")?;
        let key = text(&p["id"], 80)?;
        check(
            key.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && key.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.:-".contains(&c))
                && ids.insert(key.to_owned()),
        )?;
        label(&p["label"], 80)?;
    }
    Ok(())
}
pub fn page(v: &mut Value, t: u64, id: Option<&str>) -> Result<()> {
    project(v, "taskId items next")?;
    check(v["taskId"] == t)?;
    if !v["next"].is_null() {
        positive(&v["next"])?;
    }
    let mut seen = HashSet::new();
    for item in list(&mut v["items"], 32)? {
        metadata(item, t)?;
        check(
            id.is_none_or(|s| item["id"] == s)
                && seen.insert(item[if id.is_some() { "revision" } else { "id" }].clone()),
        )?;
    }
    Ok(())
}
fn path(s: &str) -> Result<String> {
    check(
        s.len() <= 240
            && s.split('/').all(|part| {
                let first = part.split('.').next().unwrap_or_default().to_ascii_lowercase();
                part.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                    && !part.ends_with('.')
                    && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
                    && !matches!(first.as_str(), "con" | "prn" | "aux" | "nul")
                    && !(first.len() == 4
                        && (first.starts_with("com") || first.starts_with("lpt"))
                        && first.as_bytes()[3].is_ascii_digit())
            }),
    )?;
    Ok(s.rsplit_once('.').ok_or(Invalid)?.1.to_ascii_lowercase())
}
fn bundle(v: &mut Value, mut bytes: usize) -> Result<usize> {
    project(v, "entryPage files")?;
    let entry = text(&v["entryPage"], 240)?;
    check(matches!(path(entry)?.as_str(), "html" | "htm"))?;
    let mut seen = HashSet::from([entry.to_ascii_lowercase()]);
    for file in list(&mut v["files"], 63)? {
        project(file, "path base64")?;
        let s = text(&file["path"], 240)?;
        check(seen.insert(s.to_ascii_lowercase()))?;
        let max = match path(s)?.as_str() {
            "html" | "htm" | "css" | "js" | "mjs" | "json" | "svg" | "txt" | "csv" | "md" => {
                MIB / 2
            }
            "png" | "jpeg" | "jpg" | "gif" | "webp" => 2 * MIB,
            "woff" | "woff2" | "mp4" | "webm" | "mp3" | "wav" | "pdf" | "avif" | "ico" | "otf"
            | "ttf" => 3 * MIB,
            _ => return Err(Invalid),
        };
        bytes += base64_bytes(file["base64"].as_str().ok_or(Invalid)?, max.min(3 * MIB - bytes))?;
    }
    Ok(bytes)
}
fn chart(content: &str) -> Result<()> {
    let v: Value = serde_json::from_str(content).map_err(|_| Invalid)?;
    one(&v["type"], "bar line")?;
    let labels = v["labels"].as_array().filter(|a| (1..=60).contains(&a.len())).ok_or(Invalid)?;
    for l in labels {
        label(l, 80)?;
    }
    if let Some(unit) = v.get("unit") {
        label(unit, 24)?;
    }
    for row in v["series"].as_array().filter(|a| (1..=6).contains(&a.len())).ok_or(Invalid)? {
        label(&row["label"], 80)?;
        check(row["values"].as_array().is_some_and(|a| {
            a.len() == labels.len() && a.iter().all(|n| n.as_f64().is_some_and(|n| n.abs() <= 1e12))
        }))?;
    }
    Ok(())
}
pub fn document(v: &mut Value, t: u64, id: &str, revision: Option<u64>) -> Result<()> {
    project(v, "artefact content bundle")?;
    metadata(&mut v["artefact"], t)?;
    let meta = &v["artefact"];
    check(meta["id"] == id && revision.is_none_or(|r| meta["revision"] == r))?;
    let expected = positive(&meta["bytes"])? as usize;
    let content = v["content"].as_str().ok_or(Invalid)?;
    let kind = meta["format"].as_str().ok_or(Invalid)?;
    check(kind == "html" || v.get("bundle").is_none())?;
    if kind == "image" {
        let (prefix, data) = content.split_once(";base64,").ok_or(Invalid)?;
        return check(
            matches!(
                prefix,
                "data:image/png" | "data:image/jpeg" | "data:image/webp" | "data:image/gif"
            ) && base64_bytes(data, 2 * MIB)? == expected,
        );
    }
    check(content.len() <= MIB / 2 && !content.contains('\0'))?;
    if kind == "chart" {
        chart(content)?;
    }
    let bytes = content.len();
    check(if let Some(b) = v.get_mut("bundle") { bundle(b, bytes)? } else { bytes } == expected)
}
