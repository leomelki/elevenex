//! What a window asks for, and what it gets. `StartRequest` and `StartReceipt`
//! in `packages/shared`.

use base::{
    Error, ProjectId, RepoId, Result, SessionId, TaskId, clip_utf16, digest_hex, utf16_len,
};
use files::Attachments;
use serde::{Deserialize, Serialize};

/// As long as any other prompt, in UTF-16 units.
const TEXT: usize = 64_000;
const PATHS: usize = 20;
const FILES: usize = 8;
const TITLE: usize = 80;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub(super) request_id: String,
    pub(super) text: String,
    pub(super) project_id: Option<ProjectId>,
    pub(super) paths: Option<Vec<String>>,
    pub(super) preset: Option<String>,
    /// More exact than a preset, so it counts if there are both.
    pub(super) agent: Option<Agent>,
    #[serde(default)]
    pub(super) files: Vec<File>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Agent {
    pub provider: String,
    pub model: Option<String>,
    pub reasoning: Option<String>,
    pub fast: bool,
    pub permission_mode: Option<String>,
}

/// A file that will be uploaded for the message. The window may upload it under
/// another id than this one if it has to try again, so name and size count.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct File {
    pub id: String,
    pub name: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Receipt {
    pub task: TaskId,
    pub session: SessionId,
    pub project: ProjectId,
    pub repo: RepoId,
}

impl Request {
    pub(super) fn check(&self) -> Result<()> {
        let id = &self.request_id;
        let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_');
        if id.is_empty() || id.len() > 100 || !id.bytes().all(plain) {
            return Err(Error::invalid("Invalid request id."));
        }
        if self.text.trim().is_empty() && self.files.is_empty() {
            return Err(Error::invalid("Write a message first.").code("missing-text"));
        }
        if utf16_len(&self.text) > TEXT {
            return Err(Error::too_large("Shorten the message to at most 64,000 characters.")
                .code("text-too-long"));
        }
        if self.paths.as_ref().is_some_and(|paths| !(1..=PATHS).contains(&paths.len())) {
            return Err(Error::invalid("Choose between 1 and 20 repositories."));
        }
        let named = |file: &File| !file.name.trim().is_empty() && utf16_len(&file.name) <= 255;
        let twice = |at: usize, id: &str| self.files[..at].iter().any(|other| other.id == id);
        if self.files.len() > FILES
            || !self.files.iter().all(named)
            || self.files.iter().enumerate().any(|(at, file)| twice(at, &file.id))
        {
            return Err(Error::invalid("Attach up to 8 different files."));
        }
        if self.files.iter().any(|file| file.size > Attachments::LIMIT) {
            return Err(Error::too_large("Attach files of at most 20 MB.").code("file-too-large"));
        }
        Ok(())
    }

    /// Of everything that was asked for.
    pub(super) fn digest(&self) -> Result<String> {
        Ok(digest_hex([serde_json::to_vec(self)?.as_slice()]))
    }

    /// What the task is called: the first line, as far as a list shows it.
    pub(super) fn title(&self) -> String {
        let first = self.text.lines().map(plain_line).find(|line| !line.is_empty());
        let first = first.or_else(|| self.files.first().map(|file| plain_line(&file.name)));
        let first = first.filter(|line| !line.is_empty()).unwrap_or_else(|| "New goal".into());
        let kept = clip_utf16(&first, TITLE);
        if !kept.cut {
            return first;
        }
        // At the end of a word, unless that is nearly all of it.
        let words = kept.text.rsplit_once(' ').map(|(words, _)| words);
        let words = words.filter(|words| words.len() > kept.text.len() / 2);
        format!("{}…", words.unwrap_or(kept.text).trim_end_matches([',', '.', ':', ';', ' ']))
    }
}

/// Without what marks a heading or a list, and on one line for sure.
fn plain_line(line: &str) -> String {
    let line = line.trim_start_matches(|c: char| c.is_whitespace() || "#*->".contains(c));
    let line: String = line.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The message as the lead gets it: the text, and a link to each file, which is
/// how the desktop puts files into any other message.
pub(super) fn message(text: &str, files: &[(String, std::path::PathBuf)]) -> String {
    let link = |(name, path): &(String, std::path::PathBuf)| {
        let name = name.replace(['[', ']', '\r', '\n'], "_");
        format!("[{name}](<{}>)", path.display())
    };
    let text = Some(text.trim().to_owned()).filter(|text| !text.is_empty());
    text.into_iter().chain(files.iter().map(link)).collect::<Vec<_>>().join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(change: serde_json::Value) -> Request {
        let mut whole = json!({ "requestId": "r-1", "text": "Hello" });
        whole.as_object_mut().unwrap().extend(change.as_object().unwrap().clone());
        serde_json::from_value(whole).unwrap()
    }

    #[test]
    fn a_title_is_the_first_line_that_says_something() {
        let title = |text: &str| request(json!({ "text": text })).title();
        assert_eq!(title("\n\n## Fix  the\tlogin \nand more"), "Fix the login");
        assert_eq!(title("- one"), "one");
        let long = title(&"word ".repeat(40));
        assert!(long.ends_with("word…") && utf16_len(&long) <= TITLE + 1, "{long}");
        assert_eq!(utf16_len(&title(&"😀".repeat(100))), TITLE + 1);
        let files = json!([{ "id": "a", "name": "plan.pdf", "size": 1 }]);
        assert_eq!(request(json!({ "text": " ", "files": files })).title(), "plan.pdf");
        assert_eq!(title("###"), "New goal");
    }

    #[test]
    fn only_what_can_work_is_accepted() {
        let file = |id: &str, size: u64| json!({ "id": id, "name": "a.txt", "size": size });
        for good in [
            json!({}),
            json!({ "text": "", "files": [file("a", 0)] }),
            json!({ "text": "x".repeat(TEXT) }),
            json!({ "paths": ["/a"], "projectId": 3, "preset": "p" }),
            json!({ "agent": { "provider": "x", "model": null, "reasoning": null, "fast": false, "permissionMode": null } }),
        ] {
            request(good.clone()).check().unwrap_or_else(|error| panic!("{error:?} {good:.80}"));
        }
        for bad in [
            json!({ "requestId": "a b" }),
            json!({ "requestId": "" }),
            json!({ "text": " \n" }),
            json!({ "text": "x".repeat(TEXT + 1) }),
            json!({ "paths": [] }),
            json!({ "files": [file("a", 1), file("a", 2)] }),
            json!({ "files": [file("a", Attachments::LIMIT + 1)] }),
        ] {
            assert!(request(bad.clone()).check().is_err(), "{bad:.80}");
        }
        let (one, two) = (request(json!({})), request(json!({ "preset": "p" })));
        assert_eq!(one.digest().unwrap(), request(json!({})).digest().unwrap());
        assert_ne!(one.digest().unwrap(), two.digest().unwrap());
    }

    #[test]
    fn files_are_linked_like_in_any_message() {
        let files = [("a [1].txt".to_owned(), "/up/a__1_.txt".into())];
        assert_eq!(message(" Look \n", &files), "Look\n\n[a _1_.txt](</up/a__1_.txt>)");
        assert_eq!(message(" ", &files), "[a _1_.txt](</up/a__1_.txt>)");
    }
}
