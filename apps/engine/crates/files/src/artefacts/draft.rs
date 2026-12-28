use super::{
    Chart, Format, MOST_PARTS, Part,
    address::{is_bundle_path, is_id, is_part_id},
    is_label,
    outline::outline,
};
use crate::{Root, TreePath, content_type, fault::blocking, kind};
use base::{Error, Result};
use base64::{Engine, prelude::BASE64_STANDARD};
use bytes::Bytes;
use serde::Deserialize;

/// What an agent sends to save an artefact. Exactly one of `body`, `content`,
/// `chart` and `path` holds the document.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub folder: Vec<String>,
    /// Open this one first in its folder.
    #[serde(default)]
    pub entry: bool,
    pub format: Format,
    /// The inside of an HTML page, to be wrapped in the standard style.
    pub body: Option<String>,
    /// The document itself. Base64 for a picture.
    pub content: Option<String>,
    pub chart: Option<Chart>,
    /// A file in `source`. The first page, for a bundle.
    pub path: Option<String>,
    #[serde(default)]
    pub source: Source,
    /// The folder in `source` that `path` and `files` are relative to.
    pub bundle_root: Option<String>,
    /// The other files of a bundle.
    pub files: Option<Vec<String>>,
    /// Sections of an HTML page. Markdown and charts have their own.
    #[serde(default)]
    pub parts: Vec<Part>,
    pub version_label: Option<String>,
    /// The revision this replaces. Left out for a new artefact.
    pub expected_revision: Option<u32>,
    /// Makes a retry safe: a request is carried out once.
    pub request_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    #[default]
    Checkout,
    /// The task's own folder for drafts, outside Git.
    Managed,
}

pub const LARGEST_TEXT: usize = 512 * 1024;
pub const LARGEST_PICTURE: usize = 2 * 1024 * 1024;
pub const LARGEST_BUNDLE: usize = 3 * 1024 * 1024;
pub const MOST_FILES: usize = 64;

/// A draft that was checked and read, ready to be saved.
#[derive(Debug)]
pub struct Snapshot {
    /// The document first. Paths are those that pages use to refer to each other.
    pub files: Vec<(String, Bytes)>,
    pub parts: Vec<Part>,
}

fn refused(message: impl Into<std::borrow::Cow<'static, str>>) -> Error {
    Error::invalid(message).code("invalid-artefact")
}

impl Draft {
    /// Check what can be checked without reading anything.
    fn check(&self) -> Result<()> {
        if !is_id(&self.id) {
            return Err(refused("An artefact id is a lowercase word such as latency-report."));
        }
        let labels = [(Some(&self.title), 120), (self.version_label.as_ref(), 80)];
        if labels.iter().any(|(label, most)| label.is_some_and(|label| !is_label(label, *most)))
            || self.folder.len() > 5
            || self.folder.iter().any(|name| !is_label(name, 60))
        {
            return Err(refused(
                "Titles, folders and version labels must be short and on one line.",
            ));
        }
        let mut ids: Vec<&str> = self.parts.iter().map(|part| part.id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        if ids.len() != self.parts.len()
            || self.parts.len() > MOST_PARTS
            || self.parts.iter().any(|part| !is_part_id(&part.id) || !is_label(&part.label, 80))
        {
            return Err(refused("Each part needs its own id and a short label, 24 at most."));
        }
        if self.format != Format::Html && !self.parts.is_empty() {
            return Err(refused("Only HTML takes parts. Markdown and charts have their own."));
        }
        if self.request_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 200) {
            return Err(refused("A request id has 1 to 200 characters."));
        }
        let documents = [
            self.body.is_some(),
            self.content.is_some(),
            self.chart.is_some(),
            self.path.is_some(),
        ];
        if documents.iter().filter(|given| **given).count() != 1 {
            return Err(refused("Provide exactly one of body, content, chart or path."));
        }
        if self.body.is_some() && self.format != Format::Html {
            return Err(refused("A body is a fragment of HTML. Use content for other formats."));
        }
        if self.chart.is_some() && self.format != Format::Chart {
            return Err(refused("Chart data needs the chart format."));
        }
        let bundle = self.files.is_some() || self.bundle_root.is_some();
        if bundle && (self.format != Format::Html || self.path.is_none()) {
            return Err(refused("A bundle is an HTML page given by path, with its other files."));
        }
        Ok(())
    }

    /// Check everything and read the files. `source` is where `path` points.
    pub async fn snapshot(&self, source: Option<&Root>) -> Result<Snapshot> {
        self.check()?;
        if self.files.is_some() || self.bundle_root.is_some() {
            return self.bundle(source).await;
        }
        let most = if self.format == Format::Image { LARGEST_PICTURE } else { LARGEST_TEXT };
        let bytes: Bytes = if let Some(body) = &self.body {
            if body.trim().is_empty() {
                return Err(refused("An artefact needs content."));
            }
            styled(&self.title, body).into()
        } else if let Some(chart) = &self.chart {
            serde_json::to_vec(chart)?.into()
        } else if let Some(path) = &self.path {
            read(source, path.trim_start_matches('/').to_owned(), most).await?
        } else {
            let content = self.content.as_deref().unwrap_or_default();
            if self.format == Format::Image {
                decode_picture(content)?
            } else {
                content.to_owned().into()
            }
        };
        let name = self.format.file_name();
        if bytes.len() > most {
            return Err(too_large(name, most));
        }
        if self.format == Format::Image {
            check_picture(name, &bytes, None)?;
            return Ok(Snapshot { files: vec![(name.to_owned(), bytes)], parts: Vec::new() });
        }
        let text = check_text(name, &bytes)?;
        if text.trim().is_empty() {
            return Err(refused("An artefact needs content."));
        }
        let mut parts = self.parts.clone();
        let mut document = bytes.clone();
        match self.format {
            Format::Markdown => parts = outline(text).into_iter().map(|(part, _)| part).collect(),
            Format::Chart => {
                let chart: Chart = serde_json::from_str(text).ok().filter(Chart::is_valid).ok_or_else(|| {
                    refused(
                        "A chart is a bar or line chart with up to 60 labels and 6 series, and one \
                         finite number per label in each series.",
                    )
                })?;
                parts = chart
                    .series
                    .iter()
                    .enumerate()
                    .map(|(at, series)| Part {
                        id: format!("series-{at}"),
                        label: series.label.clone(),
                    })
                    .collect();
                document = serde_json::to_vec(&chart)?.into();
            }
            _ => {}
        }
        Ok(Snapshot { files: vec![(name.to_owned(), document)], parts })
    }

    async fn bundle(&self, source: Option<&Root>) -> Result<Snapshot> {
        let first = self.path.clone().unwrap_or_default();
        let others = self.files.as_deref().unwrap_or_default();
        let root = self.bundle_root.as_deref();
        let is_file = |path: &str| is_bundle_path(path) && content_type(path).is_some();
        let mut names: Vec<String> =
            others.iter().chain([&first]).map(|path| path.to_ascii_lowercase()).collect();
        names.sort_unstable();
        names.dedup();
        if content_type(&first) != Some("text/html")
            || !is_file(&first)
            || root.is_some_and(|root| !is_bundle_path(root))
            || others.iter().any(|path| !is_file(path))
            || names.len() != others.len() + 1
            || names.len() > MOST_FILES
        {
            return Err(refused(
                "A bundle is an HTML page and other files of known types, 64 at most, each \
                 listed once by a plain relative path.",
            ));
        }
        let mut others = others.to_vec();
        others.sort();
        let (mut files, mut total) = (Vec::with_capacity(names.len()), 0);
        for path in [first].into_iter().chain(others) {
            let kind = content_type(&path).unwrap_or_default();
            let text =
                kind.starts_with("text/") || ["image/svg+xml", "application/json"].contains(&kind);
            let picture = ["image/png", "image/jpeg", "image/gif", "image/webp"].contains(&kind);
            let most = if text {
                LARGEST_TEXT
            } else if picture {
                LARGEST_PICTURE
            } else {
                LARGEST_BUNDLE
            };
            let place = root.map_or_else(|| path.clone(), |root| format!("{root}/{path}"));
            let bytes = read(source, place, most).await?;
            total += bytes.len();
            if total > LARGEST_BUNDLE {
                return Err(too_large("The bundle", LARGEST_BUNDLE));
            }
            if text {
                check_text(&path, &bytes)?;
            }
            if picture {
                check_picture(&path, &bytes, Some(kind))?;
            }
            files.push((path, bytes));
        }
        if files[0].1.iter().all(u8::is_ascii_whitespace) {
            return Err(refused("An artefact needs content."));
        }
        Ok(Snapshot { files, parts: self.parts.clone() })
    }
}

async fn read(source: Option<&Root>, path: String, most: usize) -> Result<Bytes> {
    let source = source.cloned().ok_or_else(|| refused("There is no folder to read from."))?;
    blocking(move || {
        if path.split('/').any(|name| name.starts_with('.')) {
            return Err(refused("Hidden files cannot be part of an artefact."));
        }
        let place = TreePath::parse(&path)?;
        let document = source.read_now(&place, most as u64).map_err(|error| {
            if error.has_code("file-too-large") { too_large(&path, most) } else { error }
        })?;
        Ok(document.bytes)
    })
    .await
}

fn too_large(what: &str, most: usize) -> Error {
    let limit = if most < 1024 * 1024 {
        format!("{} KiB", most / 1024)
    } else {
        format!("{} MiB", most / (1024 * 1024))
    };
    Error::too_large(format!("{what} is larger than {limit}.")).code("artefact-too-large")
}

fn check_text<'a>(name: &str, bytes: &'a [u8]) -> Result<&'a str> {
    std::str::from_utf8(bytes)
        .ok()
        .filter(|text| !text.contains('\0'))
        .ok_or_else(|| refused(format!("{name} is not UTF-8 text.")))
}

fn check_picture(name: &str, bytes: &[u8], promised: Option<&str>) -> Result<()> {
    match kind::picture(bytes) {
        Some(found) if promised.is_none_or(|promised| promised == found) => Ok(()),
        Some(found) => Err(refused(format!("{name} is really {found}. Give it the right name."))),
        None => Err(refused(format!("{name} is not a PNG, JPEG, WebP or GIF picture."))),
    }
}

fn decode_picture(content: &str) -> Result<Bytes> {
    let encoded = match content.strip_prefix("data:image/") {
        Some(url) => url.split_once(";base64,").map(|(_, data)| data).unwrap_or_default(),
        None => content,
    };
    if encoded.len() > LARGEST_PICTURE.div_ceil(3) * 4 {
        return Err(too_large("The picture", LARGEST_PICTURE));
    }
    let bytes = BASE64_STANDARD
        .decode(encoded.trim())
        .map_err(|error| refused("A picture has to be base64 or a file.").source_error(error))?;
    Ok(bytes.into())
}

/// The stylesheet of pages made from a body. Offered to authors of bundles too.
pub const DOCUMENT_STYLE: &str = include_str!("document.css");

/// The style is part of the page, so a saved revision looks the same forever.
fn styled(title: &str, body: &str) -> String {
    let title = title.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    format!(
        "<!doctype html>\n<html><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>{title}</title><style>{DOCUMENT_STYLE}</style></head>\n<body>{body}</body></html>"
    )
}
