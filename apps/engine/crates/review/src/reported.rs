//! What an agent's own file tools say they changed.
//!
//! Shown with each call, and for a whole turn where the checkout was not
//! compared. It is a claim, not an observation: a later command may have
//! undone it, and a file written without its previous contents counts as
//! written, not as new.
//!
//! The patch an agent made is used where there is one, because it has line
//! numbers. Otherwise the arguments of the call have to do.

use crate::{
    LineKind,
    changes::{ChangedFile, Changes, Details, FileStatus, Patch, Source, Summary},
    patch,
    shown::Shown,
};
use base::digest_hex;
use git::TextDiff;
use harness::{Json, ToolCall, ToolKind, ToolResult};
use serde_json::Value;
use std::{path::Path, sync::Arc};

/// Files of one call that are looked at.
const MOST_FILES: usize = 200;
/// Of arguments and result together. Comparing more is not worth it for a
/// summary; the comparison of the checkout has it.
const LARGEST_CALL: usize = 1024 * 1024;

/// The changes reported by one or more tool calls.
#[derive(Clone, Debug, Default)]
pub struct Reported {
    changes: Changes,
    digest: String,
}

impl Reported {
    /// `calls` in order, each once, with its result. Calls that failed or have
    /// no result yet changed nothing that is known. `root` is the checkout:
    /// paths in it are shown relative to it.
    pub fn new<'a>(
        calls: impl IntoIterator<Item = (&'a ToolCall, &'a ToolResult)>,
        root: &Path,
    ) -> Self {
        let mut all = Self::default();
        for (call, result) in calls {
            if result.failed || !writes_files(call.kind) {
                continue;
            }
            let files = files_of(call, result);
            let input = call.input.as_str();
            let detail = result.detail.as_ref().map_or("", Json::as_str);
            let parts = [all.digest.as_str(), &call.call_id, input, detail];
            all.digest = digest_hex(parts.map(str::as_bytes));
            for file in files {
                let one = Changes { files: file.into_files(root), ..Changes::default() };
                all.changes = all.changes.then(one);
            }
        }
        all
    }

    pub fn is_empty(&self) -> bool {
        self.changes.files.is_empty()
    }
    pub fn summary(&self) -> Summary {
        self.changes.summary()
    }

    pub(crate) fn changes(&self) -> &Changes {
        &self.changes
    }
    pub(crate) fn digest(&self) -> &str {
        &self.digest
    }
    pub(crate) fn sources(&self) -> Vec<Source> {
        if self.is_empty() { Vec::new() } else { vec![Source::Provider] }
    }
    /// Files outside the checkout, which comparing it cannot see.
    pub(crate) fn elsewhere(&self) -> Changes {
        let outside = |path: &str| {
            path.starts_with(['/', '~']) || path.starts_with("..") || path.get(1..2) == Some(":")
        };
        let files = self.changes.files.iter().filter(|(file, _)| outside(&file.path));
        Changes { files: files.cloned().collect(), ..Changes::default() }
    }
}

fn writes_files(kind: ToolKind) -> bool {
    use ToolKind as K;
    matches!(kind, K::Write | K::Edit | K::EditNotebook | K::FileChanges)
}

/// One file of a call, as the agent names it.
struct Touched {
    path: String,
    from: Option<String>,
    status: FileStatus,
    patch: String,
    note: Option<&'static str>,
}

impl Touched {
    fn new(path: &str, status: FileStatus, patch: String) -> Self {
        Self { path: path.to_owned(), from: None, status, patch, note: None }
    }

    fn into_files(self, root: &Path) -> Vec<(ChangedFile, Details)> {
        let lines = patch::count(&self.patch);
        let path = relative(&self.path, root);
        let from = self.from.map(|from| relative(&from, root)).filter(|from| *from != path);
        let mut files = Vec::new();
        if let Some(from) = &from {
            let note = Some(format!("Renamed to {path}.").into());
            let gone = ChangedFile {
                path: from.clone(),
                status: FileStatus::Deleted,
                add: 0,
                del: 0,
                old_path: None,
            };
            files.push((gone, Details { patches: Vec::new(), note }));
        }
        let status = if from.is_some() { FileStatus::Added } else { self.status };
        let file =
            ChangedFile { path, status, add: lines.added, del: lines.removed, old_path: from };
        let patches = match self.patch.is_empty() {
            true => Vec::new(),
            false => vec![Patch::Text(self.patch.into())],
        };
        files.push((file, Details { patches, note: self.note.map(Arc::from) }));
        files
    }
}

fn files_of(call: &ToolCall, result: &ToolResult) -> Vec<Touched> {
    let detail_size = result.detail.as_ref().map_or(0, |detail| detail.as_str().len());
    if call.input.as_str().len() + detail_size > LARGEST_CALL {
        #[derive(serde::Deserialize)]
        struct Target {
            file_path: String,
        }
        let too_large = |target: Target| Touched {
            note: Some("This change is too large to show."),
            ..Touched::new(&target.file_path, FileStatus::Modified, String::new())
        };
        return call.input.read::<Target>().map(too_large).into_iter().collect();
    }
    let input = call.input.value();
    let detail = result.detail.as_ref().map(Json::value).unwrap_or_default();
    let path = text(&input, &["file_path", "notebook_path", "path"]).unwrap_or_default();

    // What the agent says it did, with line numbers.
    if let Some(files) = detail["files"].as_array().filter(|files| !files.is_empty()) {
        return files.iter().take(MOST_FILES).filter_map(change).collect();
    }
    let target = text(&detail, &["filePath"]).unwrap_or(path);
    if let Some(hunks) = detail["structuredPatch"].as_array().filter(|hunks| !hunks.is_empty()) {
        return vec![Touched::new(target, FileStatus::Modified, from_hunks(hunks))];
    }
    let patches = [&detail["filediff"], &detail].into_iter();
    let patch = patches.filter_map(|from| text(from, &["patch", "diff"])).find(|p| is_patch(p));
    let path =
        if path.is_empty() { text(&detail["filediff"], &["file"]).unwrap_or(path) } else { path };
    if let Some(patch) = patch.filter(|_| !path.is_empty()) {
        return vec![Touched::new(path, status_of(&input, patch), patch.to_owned())];
    }

    // What it was asked to do.
    if let Some(changes) = input["changes"].as_array() {
        return changes.iter().take(MOST_FILES).filter_map(change).collect();
    }
    let envelope = text(&input, &["patchText", "patch", "input", "new_string"]);
    if let Some(patch) = envelope.filter(|patch| patch.trim_start().starts_with("*** Begin Patch"))
    {
        return from_envelope(patch);
    }
    if path.is_empty() {
        return Vec::new();
    }
    if let Some(edits) = input["edits"].as_array() {
        let patches: String = edits.iter().map(replacement).collect();
        return vec![Touched::new(path, FileStatus::Modified, patches)];
    }
    if call.kind == ToolKind::EditNotebook {
        let source = text(&input, &["new_source"]).unwrap_or_default();
        let mut file = Touched::new(path, FileStatus::Modified, without_numbers(source));
        file.note = Some("One cell of the notebook was changed.");
        return vec![file];
    }
    if input.get("old_string").is_some() || input.get("new_string").is_some() {
        let created = input["old_string"] == "";
        let status = if created { FileStatus::Added } else { FileStatus::Modified };
        return vec![Touched::new(path, status, replacement(&input))];
    }
    let Some(content) = text(&input, &["content", "contents"]) else {
        return vec![Touched::new(path, FileStatus::Modified, String::new())];
    };
    // An empty patch is what a new file has.
    if detail["structuredPatch"].is_array() {
        let patch = patch::whole(content, LineKind::Added);
        return vec![Touched::new(target, FileStatus::Added, patch)];
    }
    let mut file = Touched::new(path, FileStatus::Modified, without_numbers(content));
    file.note = Some("The whole file was written. What it replaced was not reported.");
    vec![file]
}

/// `{path, kind, diff}` or one of its many spellings.
fn change(change: &Value) -> Option<Touched> {
    let path = text(change, &["path", "filePath", "file_path", "file", "relativePath"])?;
    let kind = text(change, &["kind", "type", "status"])
        .or_else(|| text(&change["kind"], &["type"]))
        .unwrap_or_default();
    let status = match kind {
        "add" | "added" | "create" => FileStatus::Added,
        "delete" | "deleted" | "remove" => FileStatus::Deleted,
        _ => FileStatus::Modified,
    };
    let patch = match text(change, &["patch", "diff"]) {
        Some(patch) if is_patch(patch) && change["diffFormat"] != "content" => patch.to_owned(),
        // Of a new or deleted file some agents report the contents.
        Some(content) if status == FileStatus::Deleted => patch::whole(content, LineKind::Removed),
        Some(content) if status == FileStatus::Added => patch::whole(content, LineKind::Added),
        _ => match (text(change, &["before"]), text(change, &["after"])) {
            (None, None) => String::new(),
            (old, new) => numbered(old.unwrap_or_default(), new.unwrap_or_default()),
        },
    };
    let target = text(change, &["movePath", "move_path"])
        .or_else(|| text(&change["kind"], &["move_path"]))
        .filter(|target| *target != path);
    let mut touched = Touched::new(target.unwrap_or(path), status, patch);
    touched.from = target.map(|_| path.to_owned());
    Some(touched)
}

/// The format models write patches in: no line numbers, several files.
fn from_envelope(patch: &str) -> Vec<Touched> {
    let mut files: Vec<Touched> = Vec::new();
    for line in patch.lines() {
        let named = |prefix: &str| line.strip_prefix(prefix).map(str::trim);
        let headers = [
            ("*** Add File: ", FileStatus::Added),
            ("*** Update File: ", FileStatus::Modified),
            ("*** Delete File: ", FileStatus::Deleted),
        ];
        let header = headers.iter().find_map(|(prefix, status)| Some((named(prefix)?, *status)));
        if let Some((path, status)) = header {
            if files.len() == MOST_FILES {
                break;
            }
            files.push(Touched::new(path, status, String::new()));
            continue;
        }
        let Some(file) = files.last_mut() else { continue };
        if let Some(target) = named("*** Move to: ") {
            file.from = Some(std::mem::replace(&mut file.path, target.to_owned()));
        } else if !line.starts_with("***") {
            if file.patch.is_empty() && !line.starts_with("@@") {
                file.patch.push_str("@@\n");
            }
            file.patch.push_str(line);
            file.patch.push('\n');
        }
    }
    files
}

/// Claude Code's `structuredPatch`.
fn from_hunks(hunks: &[Value]) -> String {
    let mut patch = String::new();
    for hunk in hunks {
        let number = |key: &str| hunk[key].as_u64();
        let numbers =
            [number("oldStart"), number("oldLines"), number("newStart"), number("newLines")];
        patch.push_str(&match numbers {
            [Some(old), Some(olds), Some(new), Some(news)] => {
                format!("@@ -{old},{olds} +{new},{news} @@\n")
            }
            _ => "@@\n".to_owned(),
        });
        for line in hunk["lines"].as_array().into_iter().flatten().filter_map(Value::as_str) {
            patch.push_str(line);
            patch.push('\n');
        }
    }
    patch
}

/// Only the lines that differ between two pieces of a file.
fn replacement(edit: &Value) -> String {
    // Where the piece ends says nothing about how its last line does.
    let side = |keys: &[&str]| match text(edit, keys).unwrap_or_default() {
        text if text.is_empty() || text.ends_with('\n') => text.to_owned(),
        text => format!("{text}\n"),
    };
    let patch = numbered(&side(&["old_string", "oldText"]), &side(&["new_string", "newText"]));
    // Counted from the start of the piece, which says nothing about the file.
    let anonymous =
        |line: &str| if line.starts_with("@@ -") { "@@\n".into() } else { format!("{line}\n") };
    patch.lines().map(anonymous).collect()
}

fn numbered(old: &str, new: &str) -> String {
    let bytes = |text: &str| bytes::Bytes::copy_from_slice(text.as_bytes());
    Shown::new(Arc::new(TextDiff::new(bytes(old), bytes(new)))).patch(usize::MAX)
}

fn without_numbers(text: &str) -> String {
    patch::whole(text, LineKind::Added).lines().skip(1).fold("@@".to_owned(), |mut all, line| {
        all.push('\n');
        all.push_str(line);
        all
    })
}

fn status_of(input: &Value, patch: &str) -> FileStatus {
    let created = patch.contains("--- /dev/null") || input["old_string"] == "";
    if created { FileStatus::Added } else { FileStatus::Modified }
}

fn is_patch(text: &str) -> bool {
    text.starts_with("@@") || text.contains("\n@@")
}

fn text<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().filter_map(|key| value[*key].as_str()).find(|text| !text.is_empty())
}

/// Relative to the checkout with `/`, or as it is when outside.
fn relative(path: &str, root: &Path) -> String {
    let plain = |path: &str| if cfg!(windows) { path.replace('\\', "/") } else { path.to_owned() };
    let (path, root) = (plain(path), plain(&root.to_string_lossy()));
    let root = root.trim_end_matches('/');
    let inside = path.get(..root.len()).is_some_and(|start| match cfg!(windows) {
        true => start.eq_ignore_ascii_case(root),
        false => start == root,
    });
    let rest = path.get(root.len()..).filter(|rest| inside && rest.starts_with('/'));
    let local = rest.map_or(path.as_str(), |rest| &rest[1..]);
    local.strip_prefix("./").unwrap_or(local).to_owned()
}
