//! Just enough HTML to find elements by id and the files a page refers to.
//!
//! This reads tags, not documents: it does not repair markup the way a browser
//! does. That is fine for what it is used for, hints to the author and excerpts
//! for an agent.

use super::Part;
use serde::Serialize;
use std::collections::HashSet;

/// Something in a draft that will probably not work.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub page: String,
    pub issue: Issue,
    pub target: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Issue {
    /// The page refers to a file that is not part of the artefact.
    MissingFile,
    /// No element has the id of a declared part.
    MissingPart,
}

struct Tag<'a> {
    name: String,
    closing: bool,
    attributes: Vec<(String, std::borrow::Cow<'a, str>)>,
    start: usize,
    end: usize,
}

impl Tag<'_> {
    fn attribute(&self, name: &str) -> Option<&str> {
        self.attributes.iter().find(|(own, _)| own == name).map(|(_, value)| &**value)
    }
}

/// Elements that never have contents.
const EMPTY: &[&str] = &[
    "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track",
    "wbr",
];
/// Elements whose contents are text, whatever they look like.
const TEXT: &[&str] = &["script", "style", "textarea", "title", "xmp"];

struct Tags<'a> {
    html: &'a str,
    at: usize,
}

impl<'a> Iterator for Tags<'a> {
    type Item = Tag<'a>;

    fn next(&mut self) -> Option<Tag<'a>> {
        loop {
            let start = self.at + self.html[self.at..].find('<')?;
            let rest = &self.html[start + 1..];
            if let Some(comment) = rest.strip_prefix("!--") {
                self.at = comment.find("-->").map_or(self.html.len(), |end| start + 4 + end + 3);
                continue;
            }
            let closing = rest.starts_with('/');
            let name_start = start + 1 + usize::from(closing);
            if !self.html[name_start..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                // `<!doctype`, `<?xml`, or a lone `<` in text.
                self.at = start + 1;
                continue;
            }
            let ends = |c: char| c.is_ascii_whitespace() || c == '>' || c == '/';
            let name_end = self.html[name_start..].find(ends).map(|length| name_start + length)?;
            let name = self.html[name_start..name_end].to_ascii_lowercase();
            let (attributes, end) = self.attributes(name_end)?;
            self.at = end;
            if !closing && TEXT.contains(&name.as_str()) {
                self.at = self.end_of_text(&name, end);
            }
            return Some(Tag { name, closing, attributes, start, end });
        }
    }
}

type Attributes<'a> = Vec<(String, std::borrow::Cow<'a, str>)>;

impl<'a> Tags<'a> {
    /// The attributes from `at` on, and where the tag ends.
    fn attributes(&self, mut at: usize) -> Option<(Attributes<'a>, usize)> {
        let html = self.html;
        let mut attributes = Vec::new();
        loop {
            let skip = |c: char| !c.is_ascii_whitespace() && c != '/';
            at += html[at..].find(skip)?;
            if html[at..].starts_with('>') {
                return Some((attributes, at + 1));
            }
            let ends = |c: char| c.is_ascii_whitespace() || "=>/".contains(c);
            // A stray `=` starts a name.
            let first = html[at..].chars().next().map_or(1, char::len_utf8);
            let name_end = at + first + html[at + first..].find(ends)?;
            let name = html[at..name_end].to_ascii_lowercase();
            at = name_end;
            let after = html[at..].trim_start_matches(|c: char| c.is_ascii_whitespace());
            let mut value = "";
            if let Some(after) = after.strip_prefix('=') {
                let after = after.trim_start_matches(|c: char| c.is_ascii_whitespace());
                at = html.len() - after.len();
                let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''));
                if let Some(quote) = quote {
                    let end = at + 1 + html[at + 1..].find(quote)?;
                    value = &html[at + 1..end];
                    at = end + 1;
                } else {
                    let end =
                        at + html[at..].find(|c: char| c.is_ascii_whitespace() || c == '>')?;
                    value = &html[at..end];
                    at = end;
                }
            }
            attributes.push((name, unescape(value)));
        }
    }

    fn end_of_text(&self, name: &str, from: usize) -> usize {
        let mut at = from;
        while let Some(found) = self.html[at..].find("</") {
            at += found + 2;
            let rest = &self.html.as_bytes()[at..];
            if rest.len() >= name.len() && rest[..name.len()].eq_ignore_ascii_case(name.as_bytes())
            {
                return at - 2;
            }
        }
        self.html.len()
    }
}

/// The references that occur in addresses.
fn unescape(value: &str) -> std::borrow::Cow<'_, str> {
    if !value.contains('&') {
        return value.into();
    }
    let known = [("&quot;", "\""), ("&#39;", "'"), ("&lt;", "<"), ("&gt;", ">"), ("&amp;", "&")];
    known.iter().fold(value.to_owned(), |text, (code, c)| text.replace(code, c)).into()
}

fn tags(html: &str) -> Tags<'_> {
    Tags { html, at: 0 }
}

/// The source of the element with this id.
pub fn element<'a>(html: &'a str, id: &str) -> Option<&'a str> {
    let mut tags = tags(html);
    let open = tags.find(|tag| !tag.closing && tag.attribute("id") == Some(id))?;
    if EMPTY.contains(&open.name.as_str()) {
        return Some(&html[open.start..open.end]);
    }
    let mut depth = 1;
    for tag in tags.filter(|tag| tag.name == open.name) {
        depth = if tag.closing { depth - 1 } else { depth + 1 };
        if depth == 0 {
            return Some(&html[open.start..tag.end]);
        }
    }
    // Never closed, so a browser would close it with the page.
    Some(&html[open.start..])
}

/// Look for references to files that are not in `files`, and for declared parts
/// that no element of the first page has. Returns at most `limit` findings and
/// whether there were more.
pub fn inspect(
    pages: &[(&str, &str)],
    files: &HashSet<&str>,
    parts: &[Part],
    limit: usize,
) -> (Vec<Finding>, bool) {
    let mut findings = Vec::new();
    for (at, (page, html)) in pages.iter().enumerate() {
        let mut report = |issue, target: &str| {
            findings.push(Finding {
                page: (*page).to_owned(),
                issue,
                target: base::clip(target, 240).text.to_owned(),
            });
        };
        let mut ids = HashSet::new();
        let mut base = (*page).to_owned();
        let mut based = false;
        for tag in tags(html).filter(|tag| !tag.closing) {
            if let Some(id) = tag.attribute("id") {
                ids.insert(id.to_owned());
            }
            if tag.name == "base" && !based {
                if let Some(target) = tag.attribute("href") {
                    based = true;
                    base = resolve(page, target).unwrap_or(base);
                }
                continue;
            }
            let links = matches!(tag.name.as_str(), "a" | "area" | "link");
            let addresses = [Some("src"), Some("poster"), links.then_some("href")];
            for address in addresses.into_iter().flatten().filter_map(|name| tag.attribute(name)) {
                if let Some(target) = resolve(&base, address)
                    && !files.contains(target.as_str())
                {
                    report(Issue::MissingFile, &target);
                }
            }
        }
        if at == 0 {
            for part in parts.iter().filter(|part| !ids.contains(&part.id)) {
                report(Issue::MissingPart, &part.id);
            }
        }
    }
    let more = findings.len() > limit;
    findings.truncate(limit);
    (findings, more)
}

/// The file an address in a page leads to. `None` if it leaves the artefact or
/// stays on the page.
fn resolve(page: &str, address: &str) -> Option<String> {
    let address = address.trim();
    let path = &address[..address.find(['?', '#']).unwrap_or(address.len())];
    let scheme = path.find(':').is_some_and(|colon| !path[..colon].contains('/'));
    if path.is_empty() || scheme || path.starts_with("//") {
        return None;
    }
    let mut names: Vec<&str> = match path.starts_with('/') {
        true => Vec::new(),
        false => page.split('/').rev().skip(1).collect::<Vec<_>>().into_iter().rev().collect(),
    };
    for name in path.split('/') {
        match name {
            "" | "." => {}
            ".." => drop(names.pop()),
            name => names.push(name),
        }
    }
    // Kept for `<base>`, where it tells a folder from a page.
    let folder = path.ends_with('/') && !names.is_empty();
    Some(names.join("/") + if folder { "/" } else { "" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cuts_out_one_element() {
        let html = "<!doctype html><!-- <p id=x> --><div id='a'>1<div>2</div>3</div>\
                    <script>if (a < b) '<div id=\"b\">'</script><DIV class=c ID=b>x</DIV><img id=i src=y>";
        assert_eq!(element(html, "a"), Some("<div id='a'>1<div>2</div>3</div>"));
        assert_eq!(element(html, "b"), Some("<DIV class=c ID=b>x</DIV>"));
        assert_eq!(element(html, "i"), Some("<img id=i src=y>"));
        assert_eq!(element(html, "x"), None);
        assert_eq!(element("<p id=a>open", "a"), Some("<p id=a>open"));
    }

    #[test]
    fn survives_any_input() {
        for broken in [
            "<",
            "<a",
            "<a b",
            "<a b=",
            "<a b='",
            "<a b=\"x",
            "</",
            "<a =>",
            "<é>",
            "<a é=ü>",
            "<!--",
            "<script>",
            "< p>",
        ] {
            assert_eq!(element(broken, "none"), None, "{broken}");
            inspect(&[("a.html", broken)], &HashSet::new(), &[], 5);
        }
    }

    #[test]
    fn finds_what_is_missing() {
        let files = HashSet::from(["index.html", "pages/detail.html", "style.css"]);
        let part = Part { id: "result".into(), label: "Result".into() };
        let pages = [
            (
                "index.html",
                "<link rel=stylesheet href=style.css><a href='pages/detail.html?x#y'>More</a><a href=#top>t</a>",
            ),
            (
                "pages/detail.html",
                "<a href=../index.html>B</a><script src='https://x.y/z.js'></script>\
              <img src=absent.png><img src=/style.css><img src='data:image/png;base64,xx'><a href='a.html?a=1&amp;b=2'>",
            ),
        ];
        let (findings, more) = inspect(&pages, &files, &[part], 30);
        let short: Vec<_> = findings.iter().map(|f| (&*f.page, f.issue, &*f.target)).collect();
        assert_eq!(
            short,
            [
                ("index.html", Issue::MissingPart, "result"),
                ("pages/detail.html", Issue::MissingFile, "pages/absent.png"),
                ("pages/detail.html", Issue::MissingFile, "pages/a.html"),
            ]
        );
        assert!(!more);
        assert!(inspect(&pages, &HashSet::new(), &[], 2).1);
        let based = [("index.html", "<base href='assets/'><img src=a.png>")];
        assert_eq!(inspect(&based, &HashSet::new(), &[], 9).0[0].target, "assets/a.png");
    }
}
