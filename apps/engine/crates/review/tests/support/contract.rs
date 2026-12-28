//! What the desktop checks before it accepts a reply: the same rules as in
//! `task-review-values.ts`, `workspace-values.ts` and `session-chat-changes.ts`.
//!
//! With `REVIEW_SAMPLES` set to a folder, every checked reply is also written
//! there, so that the originals can be run over them.

use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicUsize, Ordering},
};

fn sample(kind: &str, read: &Value, page: &Value) {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let Some(folder) = std::env::var_os("REVIEW_SAMPLES") else { return };
    let name =
        format!("{kind}-{}-{}.json", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst));
    let text = json!({ "kind": kind, "read": read, "page": page }).to_string();
    std::fs::write(std::path::Path::new(&folder).join(name), text).unwrap();
}

fn count(value: &Value) -> u64 {
    value.as_u64().filter(|n| *n < 1 << 53).unwrap_or_else(|| panic!("not a count: {value}"))
}
fn lines_of(value: &Value) -> (u64, u64) {
    (count(&value["add"]), count(&value["del"]))
}
fn is_revision(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        text.len() == 64 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn text(value: &Value, most: usize) -> &str {
    let text = value.as_str().unwrap_or_else(|| panic!("not a text: {value}"));
    assert!(text.encode_utf16().count() <= most, "{} units", text.encode_utf16().count());
    text
}
fn path(value: &Value) -> &str {
    let path = text(value, 4096);
    let bytes = path.as_bytes();
    assert!(!(bytes.get(1) == Some(&b':') && bytes[0].is_ascii_alphabetic()), "{path}");
    for part in path.split(['/', '\\']) {
        assert!(!part.is_empty() && part != "." && part != "..", "{path}");
        assert!(!part.eq_ignore_ascii_case(".git"), "{path}");
    }
    path
}

fn lines(value: &Value) -> &Vec<Value> {
    let lines = value.as_array().unwrap();
    assert!(lines.len() <= 400);
    for line in lines {
        text(&line["id"], 1000);
        text(&line["text"], 4000);
        assert!(["add", "del", "context"].contains(&line["kind"].as_str().unwrap()));
        for optional in ["oldNumber", "newNumber"] {
            line.get(optional).map(count);
        }
        line.get("evidence").map(|evidence| text(evidence, 300));
    }
    lines
}

fn identity(read: &Value, page: &Value) -> (u64, Option<u64>) {
    assert_eq!(page["taskId"], read["taskId"]);
    assert_eq!(page["comparison"], read["comparison"]);
    assert_eq!(count(&page["offset"]), count(&read["offset"]));
    assert!(is_revision(&page["revision"]));
    assert!(read["revision"].is_null() || read["revision"] == page["revision"]);
    let offset = count(&page["offset"]);
    let next = page.get("nextOffset").unwrap();
    let next = (!next.is_null()).then(|| count(next));
    assert!(next.is_none_or(|next| next > offset));
    (offset, next)
}

pub fn files_page(read: &Value, page: &Value) {
    sample("reviewPage", read, page);
    let (offset, next) = identity(read, page);
    let files = page["files"].as_array().unwrap();
    assert!(files.len() <= 100);
    let mut names = HashSet::new();
    for file in files {
        assert!(names.insert(path(&file["path"])), "{file} is there twice");
        file.get("oldPath").map(path);
        assert!(["A", "M", "D", "R"].contains(&file["status"].as_str().unwrap()), "{file}");
        lines_of(file);
    }
    let (total, end) = (count(&page["total"]), offset + files.len() as u64);
    assert!(end <= total);
    assert_eq!(next, (end < total).then_some(end));
    lines_of(&page["lineTotals"]);
    if let Some(many) = page.get("tooMany") {
        assert_eq!(total, 0);
        count(many);
    }
    text(&page["branch"], 4096);
    if !page["base"].is_null() {
        text(&page["base"], 4096);
    }
    let head = page.get("head").unwrap();
    assert!(head.is_null() || matches!(head.as_str().unwrap().len(), 40 | 64));
}

pub fn file_page(read: &Value, page: &Value) {
    sample("reviewFilePage", read, page);
    let (offset, next) = identity(read, page);
    assert!(is_revision(&page["fileRevision"]));
    assert!(read["fileRevision"].is_null() || read["fileRevision"] == page["fileRevision"]);
    assert_eq!(page["path"], read["path"]);
    assert!(next.is_none_or(|next| next <= offset + 200));
    let lines = lines(&page["lines"]);
    page.get("notice").map(|notice| text(notice, 4000));
    if let Some(context) = read.get("context").filter(|context| !context.is_null()) {
        assert!(page.get("gaps").is_none() && next.is_none());
        assert_eq!(lines.len() as u64, count(&context["count"]));
        for (at, line) in lines.iter().enumerate() {
            assert_eq!(line["kind"], "context");
            let (old, new) = (count(&line["oldNumber"]), count(&line["newNumber"]));
            assert!(old > 0 && new > 0);
            if at > 0 {
                assert_eq!(old, count(&lines[at - 1]["oldNumber"]) + 1);
                assert_eq!(new, count(&lines[at - 1]["newNumber"]) + 1);
            }
        }
    }
    let mut last = None;
    for gap in page.get("gaps").into_iter().flat_map(|gaps| gaps.as_array().unwrap()) {
        let row = count(&gap["row"]);
        assert!(row >= offset && row < next.unwrap_or(offset + 200) && count(&gap["count"]) > 0);
        assert_eq!(gap["placement"] == "first", row == 0);
        assert!(["first", "between", "last"].contains(&gap["placement"].as_str().unwrap()));
        assert!(last.is_none_or(|last| row > last));
        last = Some(row);
    }
}

pub fn commit_preview(read: &Value, page: &Value) {
    let mut page = page.clone();
    // Added by the server, which knows what is running.
    page["running"] = json!([]);
    sample("commitPreview", read, &page);
    assert!(is_revision(&page["revision"]) && page["taskId"] == read["taskId"]);
    let cursor = page.get("nextCursor").unwrap();
    assert!(cursor.is_null() || cursor.as_str().unwrap().parse::<u32>().is_ok_and(|at| at > 0));
    for number in ["total", "matches", "unstaged"] {
        count(&page[number]);
    }
    for number in ["files", "add", "del", "staged", "unstaged"] {
        count(&page["selected"][number]);
    }
    let items = page["items"].as_array().unwrap();
    assert!(items.len() <= 100);
    for file in items {
        text(&file["path"], 4096);
        assert!(["A", "M", "D", "R", "U"].contains(&file["status"].as_str().unwrap()), "{file}");
        lines_of(file);
        assert!(file["staged"].is_boolean());
        assert!(file.get("flag").is_none_or(|flag| flag == "secrets"));
    }
}

pub fn summary(raw: &Value, most: usize) {
    let files = raw["files"].as_array().unwrap();
    assert!(files.len() <= most);
    let mut names = HashSet::new();
    let (mut add, mut del) = (0, 0);
    for file in files {
        let name = text(&file["path"], 1000);
        assert!(!name.is_empty() && names.insert(name), "{file}");
        assert!(["A", "M", "D"].contains(&file["status"].as_str().unwrap()), "{file}");
        let (added, deleted) = lines_of(file);
        add += added;
        del += deleted;
    }
    let total = count(&raw["total"]);
    assert!(total >= files.len() as u64);
    assert!(raw.get("shared").is_none_or(|shared| *shared == json!(true)));
    if let Some(totals) = raw.get("lineTotals") {
        let (all, gone) = lines_of(totals);
        assert!(add <= all && del <= gone);
        assert!(files.len() as u64 != total || (add, del) == (all, gone));
    }
    for source in raw.get("sources").into_iter().flat_map(|sources| sources.as_array().unwrap()) {
        assert_eq!(source, "provider");
    }
    raw.get("notice").map(|notice| text(notice, 4000));
}

pub fn changes_page(turn: &str, file: Option<&str>, source: &str, page: &Value) {
    let read = json!({ "turnId": turn, "path": file, "source": source });
    sample("changesPage", &read, page);
    summary(page, 100);
    assert_eq!(page["turnId"], turn);
    assert_eq!(page.get("source").map_or("net", |source| source.as_str().unwrap()), source);
    assert!(is_revision(&page["revision"]));
    let (offset, total) = (count(&page["offset"]), count(&page["total"]));
    let files = page["files"].as_array().unwrap();
    assert!(offset + files.len() as u64 <= total);
    let next = page.get("nextOffset").unwrap();
    assert!(next.is_null() || (count(next) > offset && count(next) < total));
    let content = page.get("content").unwrap();
    assert_eq!(content.is_null(), file.is_none());
    if let Some(file) = file {
        assert!(files.iter().any(|listed| listed["path"] == file));
        assert_eq!(content["path"], file);
        lines(&content["lines"]);
        assert!(content["nextOffset"].is_null() || content["nextOffset"].is_u64());
        content.get("error").map(|error| text(error, 4000));
    }
}
