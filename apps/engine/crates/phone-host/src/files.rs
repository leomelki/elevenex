use super::{validate::*, *};

fn string(v: &Value, max: usize) -> Result<&str> {
    let s = text(v, max)?;
    check(!s.contains('\0'))?;
    Ok(s)
}
fn digest(v: &Value) -> Result<()> {
    check(v.as_str().is_some_and(|s| hex(s, 64)))
}
fn place(v: &Value, root: bool) -> Result<()> {
    let s = string(v, 4096)?;
    if s == "/" && root {
        return Ok(());
    }
    check(
        s.starts_with('/')
            && !s.contains(['\\', ':'])
            && !s.chars().any(char::is_control)
            && s[1..].split('/').all(|p| {
                !matches!(p, "" | "." | "..")
                    && !p.trim_end_matches([' ', '.']).eq_ignore_ascii_case(".git")
            }),
    )
}
pub fn request(op: &str, b: &Value) -> Result<()> {
    let names = match op {
        "read" | "mkdir" | "stat" => "identity path",
        "directory" => "identity path after",
        "write" => "identity path revision content",
        "delete" => "identity path revision",
        "rename" => "identity path target",
        "changes" => "identity after",
        "search-page" | "search-cancel" => "identity id",
        "filenames" => "identity query limit folder includes excludes useIgnoreFiles",
        "search" => {
            "identity query limit folder includes excludes useIgnoreFiles regex caseSensitive word"
        }
        _ => return Err(Forbidden),
    };
    keys(b, names)?;
    digest(&b["identity"])?;
    match op {
        "search-page" | "search-cancel" => {
            id(&b["id"])?;
        }
        "changes" => {
            count(&b["after"])?;
        }
        "filenames" | "search" => {
            string(&b["query"], 4096)?;
            if !b["folder"].is_null() {
                place(&b["folder"], true)?;
            }
            if let Some(n) = b.get("limit") {
                integer(n, 1, if op == "search" { 2000 } else { 200 })?;
            }
            for k in ["regex", "caseSensitive", "word", "useIgnoreFiles"] {
                if let Some(v) = b.get(k) {
                    flag(v)?;
                }
            }
            for k in ["includes", "excludes"] {
                if let Some(v) = b.get(k) {
                    for p in v.as_array().filter(|a| a.len() <= 64).ok_or(Invalid)? {
                        string(p, 1024)?;
                    }
                }
            }
        }
        _ => {
            place(&b["path"], matches!(op, "stat" | "directory"))?;
            if op == "directory" && !b["after"].is_null() {
                string(&b["after"], 4096)?;
            }
            if op == "rename" {
                place(&b["target"], false)?;
            }
            if matches!(op, "write" | "delete") && !b["revision"].is_null() {
                digest(&b["revision"])?;
            }
            if op == "write" {
                check(b.get("revision").is_some())?;
                base64_bytes(string(&b["content"], 12 * MIB)?, 8 * MIB)?;
            }
        }
    }
    Ok(())
}
pub fn response(v: &mut Value, t: u64, op: &str) -> Result<()> {
    check(v.is_object())?;
    match op {
        "describe" => {
            project(v, "taskId identity storageIdentity name branch")?;
            check(v["taskId"] == t)?;
            digest(&v["identity"])?;
            digest(&v["storageIdentity"])?;
            string(&v["name"], 256)?;
            string(&v["branch"], 256)?;
        }
        "stat" => {
            project(v, "type size ctime mtime permissions")?;
            integer(&v["type"], 1, 2)?;
            for k in ["size", "ctime", "mtime"] {
                check(v[k].as_f64().is_some_and(|n| (0.0..=SAFE as f64).contains(&n)))?;
            }
            check(v.get("permissions").is_none_or(|n| n == 1))?;
        }
        "read" => {
            project(v, "content revision")?;
            digest(&v["revision"])?;
            base64_bytes(string(&v["content"], 12 * MIB)?, 8 * MIB)?;
        }
        "write" => {
            project(v, "revision")?;
            digest(&v["revision"])?;
        }
        "directory" => {
            project(v, "entries next")?;
            for e in list(&mut v["entries"], 200)? {
                project(e, "name type")?;
                let name = string(&e["name"], 4096)?;
                check(!matches!(name, "" | "." | "..") && !name.contains('/'))?;
                integer(&e["type"], 1, 2)?;
            }
            if !v["next"].is_null() {
                string(&v["next"], 4096)?;
            }
        }
        "filenames" | "changes" => {
            if op == "changes" {
                project(v, "taskName branch sequence reset paths")?;
                count(&v["sequence"])?;
                flag(&v["reset"])?;
                for k in ["taskName", "branch"] {
                    if let Some(s) = v.get(k) {
                        string(s, 256)?;
                    }
                }
            } else {
                project(v, "paths limited")?;
                flag(&v["limited"])?;
            }
            for s in list(&mut v["paths"], if op == "changes" { 128 } else { 200 })? {
                string(s, 4096)?;
            }
        }
        "search" | "search-page" => {
            project(v, "id done limited error rows")?;
            id(&v["id"])?;
            flag(&v["done"])?;
            flag(&v["limited"])?;
            if let Some(e) = v.get("error") {
                string(e, 1000)?;
            }
            for row in list(&mut v["rows"], 100)? {
                project(row, "path line start end text")?;
                string(&row["path"], 4096)?;
                string(&row["text"], 2048)?;
                for key in ["line", "start", "end"] {
                    count(&row[key])?;
                }
            }
        }
        _ => {
            check(v["accepted"] == true)?;
            *v = json!({"accepted":true});
        }
    }
    Ok(())
}
