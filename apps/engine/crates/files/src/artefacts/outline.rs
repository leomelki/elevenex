use super::{MOST_PARTS, Part};
use base::clip_utf16;
use std::{collections::HashSet, ops::Range};

/// The headings of a Markdown document, each with the text up to the next one.
///
/// The ids are the ones the desktop derives from the same headings, so a link
/// made by one works in the other.
pub fn outline(text: &str) -> Vec<(Part, Range<usize>)> {
    let mut found: Vec<(Part, usize)> = Vec::new();
    let mut ids = HashSet::new();
    let mut fence: Option<(char, usize)> = None;
    let mut start = 0;
    for line in text.split_inclusive('\n') {
        let (at, content) = (start, line.trim_end_matches(['\n', '\r']));
        start += line.len();
        let marker = fence_marker(content);
        if let Some((mark, length)) = fence {
            if marker.is_some_and(|(c, n, rest)| c == mark && n >= length && rest.trim().is_empty())
            {
                fence = None;
            }
            continue;
        }
        if let Some((mark, length, _)) = marker {
            fence = Some((mark, length));
            continue;
        }
        let Some(label) = heading(content) else { continue };
        let base = slug(&label);
        let mut id = base.clone();
        let mut number = 1;
        while !ids.insert(id.clone()) {
            number += 1;
            id = format!("{base}-{number}");
        }
        found.push((Part { id, label }, at));
        if found.len() == MOST_PARTS {
            break;
        }
    }
    let ends: Vec<usize> = found.iter().skip(1).map(|(_, at)| *at).chain([text.len()]).collect();
    found.into_iter().zip(ends).map(|((part, from), to)| (part, from..to)).collect()
}

/// Up to three spaces are allowed before headings and fences.
fn unindented(line: &str) -> Option<&str> {
    let text = line.trim_start_matches(' ');
    (line.len() - text.len() <= 3).then_some(text)
}

fn fence_marker(line: &str) -> Option<(char, usize, &str)> {
    let text = unindented(line)?;
    let mark = text.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let rest = text.trim_start_matches(mark);
    let length = text.len() - rest.len();
    (length >= 3).then_some((mark, length, rest))
}

fn heading(line: &str) -> Option<String> {
    let text = unindented(line)?;
    let title = text.trim_start_matches('#');
    if !(1..=3).contains(&(text.len() - title.len())) || !title.starts_with([' ', '\t']) {
        return None;
    }
    let title = clip_utf16(title.trim(), 512).text;
    // Closing marks are decoration, if something precedes them.
    let open = title.trim_end_matches('#');
    let title = if open.ends_with([' ', '\t']) { open } else { title };
    let plain: String = without_links(title).chars().filter(|c| !"*_~`".contains(*c)).collect();
    let words = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    let label = clip_utf16(&words, 80).text.to_owned();
    (!label.is_empty()).then_some(label)
}

/// `[text](address)` and `![text](address)` become `text`.
fn without_links(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('[') {
        let link = rest[start + 1..].split_once("](").and_then(|(label, after)| {
            let end = after.find(')').filter(|_| !label.contains([']', '[']))?;
            Some((label, &after[end + 1..]))
        });
        match link {
            Some((label, after)) => {
                out.push_str(rest[..start].strip_suffix('!').unwrap_or(&rest[..start]));
                out.push_str(label);
                rest = after;
            }
            None => {
                out.push_str(&rest[..=start]);
                rest = &rest[start + 1..];
            }
        }
    }
    out + rest
}

fn slug(label: &str) -> String {
    let mut slug = String::new();
    for c in label.chars() {
        for c in unaccented(c).chars().flat_map(char::to_lowercase) {
            if c.is_ascii_alphanumeric() {
                slug.push(c);
            } else if !is_accent(c) && !slug.ends_with('-') && !slug.is_empty() {
                slug.push('-');
            }
        }
    }
    slug.truncate(72);
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { "section".to_owned() } else { slug.to_owned() }
}

fn is_accent(c: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&c)
}

/// The plain letters behind an accented one, for the Latin alphabets. JavaScript
/// asks Unicode's tables; these are the entries that end in ASCII and occur in
/// real headings.
fn unaccented(c: char) -> std::borrow::Cow<'static, str> {
    const LETTERS: &[(&str, &str)] = &[
        ("aàáâãäåāăąǎªÀÁÂÃÄÅĀĂĄǍ", "a"),
        ("çćĉċčÇĆĈĊČ", "c"),
        ("ďĎ", "d"),
        ("èéêëēĕėęěÈÉÊËĒĔĖĘĚ", "e"),
        ("ĝğġģǧĜĞĠĢǦ", "g"),
        ("ĥĤ", "h"),
        ("ìíîïĩīĭįǐÌÍÎÏĨĪĬĮİǏ", "i"),
        ("ĵĴ", "j"),
        ("ķǩĶǨ", "k"),
        ("ĺļľĹĻĽ", "l"),
        ("ñńņňÑŃŅŇ", "n"),
        ("òóôõöōŏőǒơºÒÓÔÕÖŌŎŐǑƠ", "o"),
        ("ŕŗřŔŖŘ", "r"),
        ("śŝşšșŚŜŞŠȘ", "s"),
        ("ţťțŢŤȚ", "t"),
        ("ùúûüũūŭůűųǔưÙÚÛÜŨŪŬŮŰŲǓƯ", "u"),
        ("ŵŴ", "w"),
        ("ýÿŷÝŸŶ", "y"),
        ("źżžŹŻŽ", "z"),
        ("ﬀ", "ff"),
        ("ﬁ", "fi"),
        ("ﬂ", "fl"),
        ("™", "tm"),
        ("…", "..."),
        ("⁰", "0"),
        ("¹₁", "1"),
        ("²₂", "2"),
        ("³₃", "3"),
        ("½", "1/2"),
        ("¼", "1/4"),
    ];
    // Vietnamese letters come in one block, grouped by the letter they are based on.
    let vietnamese = match c {
        '\u{1ea0}'..='\u{1eb7}' => Some("a"),
        '\u{1eb8}'..='\u{1ec7}' => Some("e"),
        '\u{1ec8}'..='\u{1ecb}' => Some("i"),
        '\u{1ecc}'..='\u{1ee3}' => Some("o"),
        '\u{1ee4}'..='\u{1ef1}' => Some("u"),
        '\u{1ef2}'..='\u{1ef9}' => Some("y"),
        _ => None,
    };
    let known = || LETTERS.iter().find(|(letters, _)| letters.contains(c)).map(|(_, l)| *l);
    match vietnamese.or_else(|| known().filter(|_| !c.is_ascii())) {
        Some(plain) => plain.into(),
        None => c.to_string().into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(text: &str) -> Vec<String> {
        outline(text).into_iter().map(|(part, _)| part.id).collect()
    }

    #[test]
    fn headings_get_the_ids_the_desktop_gives_them() {
        // Expected values computed with `markdownArtefactSections` in packages/shared.
        let text = "intro\n# Overview\ntext\n## Résumé & *next* steps ##\n### [Linked `code`](x) — end\n\
                    #### too deep\n```md\n# not a heading\n```\n# Overview\n#no\n    # code\n# 日本語\n";
        assert_eq!(
            ids(text),
            ["overview", "resume-next-steps", "linked-code-end", "overview-2", "section"]
        );
        let sections = outline(text);
        assert_eq!(&text[sections[0].1.clone()], "# Overview\ntext\n");
        assert!(text[sections[2].1.clone()].contains("not a heading"));
        assert_eq!(sections[1].0.label, "Résumé & next steps");
        assert_eq!(sections.last().unwrap().1.end, text.len());
    }

    #[test]
    fn unusual_headings_get_the_same_ids_too() {
        // Computed with the same function.
        let text = "# Größe & Maß\n## Straße ½ x² ﬁn™\n### Đường phố Việt Nam\n## Łódź çà ÿ\n# ##\n\
                    #   \n# a ##b\n# x [a](b) ![c](d) [e] (f) [g](h\n# A—B…C\n~~~\n# in\n```\n# in\n\
                    ~~~~\n# out #\n# İstanbul ørsted æ\n# 1. Über_uns\n";
        assert_eq!(
            ids(text),
            [
                "gro-e-ma",
                "stra-e-1-2-x2-fintm",
                "uong-pho-viet-nam",
                "odz-ca-y",
                "section",
                "a-b",
                "x-a-c-e-f-g-h",
                "a-b-c",
                "out",
                "istanbul-rsted",
                "1-uberuns",
            ]
        );
        assert_eq!(ids(&format!("# {}", "é".repeat(100))), ["e".repeat(72)]);
        assert_eq!(outline("# x [a](b) ![c](d) [e] (f) [g](h")[0].0.label, "x a c [e] (f) [g](h");
    }

    #[test]
    fn stays_within_its_limit() {
        let many = "# same\n".repeat(100);
        let ids = ids(&many);
        assert_eq!((ids.len(), ids.last().unwrap().as_str()), (MOST_PARTS, "same-24"));
        assert!(outline("# \n").is_empty());
    }
}
