//! Pictures, videos and files that belong to a row. The row carries references;
//! the bytes are read one by one when they are shown (see `read::media`).

use crate::{
    text::cut,
    wire::{MediaKind, MediaRef},
};
use base::utf16_len;
use harness::{Image, Item};
use session::Attachment;
use std::path::{Component, Path, PathBuf};

const MOST: usize = 12;
const PATH: usize = 4000;
const CAPTION: usize = 200;

/// Where the bytes of a reference are.
#[derive(Clone, Debug, PartialEq)]
pub enum Source {
    /// The image with this index in the item.
    Image(usize),
    /// A path or a link in the text, to be resolved with care.
    Path(String),
}

/// Everything a row shows, in the order of the ids its references have.
#[derive(Default)]
pub struct Shown(Vec<(MediaRef, Source)>);

impl Shown {
    pub fn refs(self) -> Vec<MediaRef> {
        self.0.into_iter().map(|(media, _)| media).collect()
    }
    pub fn source(self, id: usize) -> Option<Source> {
        self.0.into_iter().nth(id).map(|(_, source)| source)
    }
    /// The pictures among them.
    pub fn images(self) -> impl Iterator<Item = Source> {
        self.0.into_iter().filter(|(media, _)| media.kind == MediaKind::Image).map(|(_, s)| s)
    }

    /// Files a message names, without the images that came with it.
    pub fn named(text: &str, attachments: &[Attachment], uploads: &[PathBuf]) -> Self {
        let mut files = Self::default();
        let named = text.lines().filter_map(file_link).filter(|(_, path)| is_upload(uploads, path));
        let attached = attachments.iter().map(|file| (&*file.name, &*file.path));
        for (name, path) in attached.chain(named) {
            files.add(path, name, false, Source::Path(path.to_owned()), kind_of(path));
        }
        files
    }

    fn add(&mut self, path: &str, caption: &str, inline: bool, source: Source, kind: MediaKind) {
        let known = self.0.iter().any(|(media, _)| media.path == path);
        if known || self.0.len() == MOST || utf16_len(path) > PATH {
            return;
        }
        let (id, caption) = (self.0.len().to_string(), cut(caption, CAPTION));
        self.0.push((MediaRef { caption, id, inline, kind, path: path.to_owned() }, source));
    }

    fn add_images(&mut self, item: &Item, images: &[Image]) {
        for (index, image) in images.iter().enumerate() {
            let (Image::Inline { mime, .. } | Image::File { mime, .. } | Image::Saved { mime, .. }) =
                image;
            if matches!(&**mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp") {
                let path = format!("chat-image-{}-{index}", url_safe(&item.id));
                self.add(&path, "Image", true, Source::Image(index), MediaKind::Image);
            }
        }
    }
}

/// What a tool returned.
pub fn of_result(item: &Item, images: &[Image]) -> Shown {
    let mut shown = Shown::default();
    shown.add_images(item, images);
    shown
}

/// What an assistant embedded in its text with `![caption](path)`.
pub fn of_answer(text: &str) -> Shown {
    let mut shown = Shown::default();
    embedded(&mut shown, text);
    shown
}

/// What a person sent along. `uploads` are the folders their files are kept in. A
/// message that names uploaded files shows those: the images the agent got are
/// the same ones.
pub fn of_message(
    item: &Item,
    text: &str,
    images: &[Image],
    attachments: &[Attachment],
    uploads: &[PathBuf],
) -> Shown {
    let files = Shown::named(text, attachments, uploads);
    if !files.0.is_empty() {
        return files;
    }
    let mut shown = Shown::default();
    shown.add_images(item, images);
    embedded(&mut shown, text);
    shown
}

fn embedded(shown: &mut Shown, text: &str) {
    if !text.contains("![") {
        return;
    }
    for (caption, path) in text.lines().filter_map(embed) {
        if is_local(path) {
            shown.add(path, caption, false, Source::Path(path.to_owned()), kind_of(path));
        }
    }
}

/// `![caption](path)` or `![caption](<path>)`, alone on its line.
fn embed(line: &str) -> Option<(&str, &str)> {
    let (caption, rest) = line.trim_end().strip_prefix("![")?.split_once("](")?;
    let target = rest.strip_suffix(')')?;
    let bracketed = target.strip_prefix('<').and_then(|inner| inner.strip_suffix('>'));
    let path = bracketed.unwrap_or(target);
    let stops: &[char] = if bracketed.is_some() { &['<', '>'] } else { &['<', '>', ')'] };
    (!caption.contains(']') && !path.is_empty() && !path.contains(stops)).then_some((caption, path))
}

/// `[name](<path>)`, alone on its line: how the composer names an upload.
pub fn file_link(line: &str) -> Option<(&str, &str)> {
    let (name, rest) = line.trim_end().strip_prefix('[')?.split_once("](<")?;
    let path = rest.strip_suffix(">)")?;
    (!name.is_empty() && !name.contains(']') && !path.contains('>')).then_some((name, path))
}

/// Whether the path is a file a person uploaded: `<uploads>/<session>/<id>/<name>`.
pub fn is_upload(uploads: &[PathBuf], path: &str) -> bool {
    let below = uploads.iter().find_map(|folder| Path::new(path).strip_prefix(folder).ok());
    let Some(below) = below else { return false };
    let names: Option<Vec<&str>> = below
        .components()
        .map(|part| match part {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect();
    matches!(names.as_deref(), Some([session, id, _])
        if session.bytes().all(|b| b.is_ascii_digit()) && id.len() == 36)
}

/// Not a web address or another machine.
fn is_local(path: &str) -> bool {
    let bytes = path.as_bytes();
    let drive = matches!(bytes, [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic());
    let scheme = path.split_once(':').is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    !path.starts_with("//") && !path.starts_with("\\\\") && (drive || !scheme)
}

fn kind_of(path: &str) -> MediaKind {
    let extension = path.rsplit_once('.').map(|(_, end)| end.to_ascii_lowercase());
    match extension.as_deref() {
        Some("png" | "jpg" | "jpeg" | "gif" | "webp") => MediaKind::Image,
        Some("mp4" | "webm" | "mov" | "m4v" | "ogv") => MediaKind::Video,
        _ => MediaKind::File,
    }
}

/// The reference stands in Markdown, so it has to be free of its punctuation.
fn url_safe(id: &str) -> String {
    let plain = |c: char| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' };
    id.chars().map(plain).take(200).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use base::Millis;
    use harness::Body;

    fn item() -> Item {
        Item { id: "a:1".into(), at: Millis(0), body: Body::User(harness::UserMessage::default()) }
    }

    #[test]
    fn answers_embed_local_media_only() {
        let text = "Look:\n![A shot](out/a.png)\n![](<C:/my files/clip.mp4>)  \n\
                    ![x](https://e.com/a.png)\ninline ![y](b.png)\n![z](//host/a.png)\n![d](a.png) .";
        let refs = of_answer(text).refs();
        let seen: Vec<_> = refs.iter().map(|m| (&*m.id, &*m.path, m.kind, m.inline)).collect();
        assert_eq!(
            seen,
            [
                ("0", "out/a.png", MediaKind::Image, false),
                ("1", "C:/my files/clip.mp4", MediaKind::Video, false)
            ]
        );
    }

    #[test]
    fn uploads_stand_for_the_images_the_agent_got() {
        let uploads = std::env::temp_dir().join("uploads");
        let file = uploads.join("12").join("0b0e3f4e-0000-4000-8000-000000000001").join("a.png");
        let text = format!("See\n\n[a.png](<{}>)\n\n[doc](<C:/other/x.md>)", file.display());
        let images = [Image::Saved { mime: "image/png".into(), index: 0 }];
        let elsewhere = std::env::temp_dir().join("elsewhere");
        let folders = [elsewhere, uploads.clone()];
        let refs = of_message(&item(), &text, &images, &[], &folders).refs();
        assert_eq!(refs.len(), 1);
        assert!(!refs[0].inline && refs[0].caption == "a.png");
        let pasted = of_message(&item(), "no link", &images, &[], &folders);
        assert_eq!(pasted.source(0), Some(Source::Image(0)));
        assert!(!is_upload(&folders, &uploads.join("12/../../x").to_string_lossy()));
    }
}
