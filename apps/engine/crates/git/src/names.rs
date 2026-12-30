//! Which names a branch may have, by the rules of `git check-ref-format`.

use base::{Error, Result};

/// Whether `name` is a well-formed full ref name such as `refs/heads/main`.
/// Also what makes it safe to look for the ref on disk.
pub(crate) fn is_ref(name: &str) -> bool {
    name.starts_with("refs/")
        && !name.ends_with(['/', '.'])
        && !name.contains("..")
        && !name.contains("@{")
        && !name.contains(|c: char| c.is_ascii_control() || " ~^:?*[\\".contains(c))
        && name
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.') && !part.ends_with(".lock"))
}

/// Check a name for a branch the engine is asked to create.
pub fn check_branch_name(name: &str) -> Result<()> {
    let taken_by_git = name == "HEAD" || name == "@" || name.starts_with('-');
    if name.len() > 240 || taken_by_git || !is_ref(&format!("refs/heads/{name}")) {
        let reason = if name.trim().is_empty() {
            "Enter a branch name.".to_owned()
        } else {
            format!("“{name}” is not a valid branch name.")
        };
        return Err(Error::invalid(reason).code("invalid-branch"));
    }
    if cfg!(windows) && !name.split('/').all(is_windows_file_name) {
        return Err(Error::invalid(format!("Windows cannot store a branch named “{name}”."))
            .code("invalid-branch"));
    }
    Ok(())
}

/// A ref is a file, and some names are devices or cannot be written.
fn is_windows_file_name(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or_default().to_ascii_uppercase();
    let numbered = |prefix: &str| {
        stem.strip_prefix(prefix).is_some_and(|n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
    };
    let device =
        ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str()) || numbered("COM") || numbered("LPT");
    !device && !part.contains(['<', '>', '"', '|']) && !part.ends_with('.')
}

/// A branch name for a task title: lower-case ASCII words joined by `-`.
pub fn branch_slug(title: &str) -> String {
    const LONGEST: usize = 60;
    let mut slug = String::new();
    for c in title.trim().chars().flat_map(char::to_lowercase) {
        if slug.len() >= LONGEST {
            break;
        }
        match plain_letters(c) {
            Some(letters) => slug.push_str(letters),
            None if c.is_ascii_alphanumeric() => slug.push(c),
            // A combining accent belongs to the letter before it.
            None if ('\u{300}'..='\u{36f}').contains(&c) => {}
            None if !slug.is_empty() && !slug.ends_with('-') => slug.push('-'),
            None => {}
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() { "task".to_owned() } else { slug.to_owned() }
}

fn plain_letters(c: char) -> Option<&'static str> {
    Some(match c {
        'à'..='å' | 'ā' | 'ă' | 'ą' => "a",
        'ç' | 'ć' | 'č' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è'..='ë' | 'ē' | 'ė' | 'ę' | 'ě' => "e",
        'ğ' => "g",
        'ì'..='ï' | 'ī' | 'į' | 'ı' => "i",
        'ł' | 'ľ' => "l",
        'ñ' | 'ń' | 'ň' => "n",
        'ò'..='ö' | 'ø' | 'ō' | 'ő' => "o",
        'ř' => "r",
        'ś' | 'š' | 'ş' | 'ș' => "s",
        'ť' | 'ţ' | 'ț' => "t",
        'ù'..='ü' | 'ū' | 'ů' | 'ű' | 'ų' => "u",
        'ý' | 'ÿ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        'æ' => "ae",
        'œ' => "oe",
        'ß' => "ss",
        'þ' => "th",
        // An apostrophe separates words in French and joins them in English.
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn follows_gits_rules_for_names() {
        for good in ["main", "feature/a.b", "fix-é", "a@b", "x.lock.y", "UPPER", "a/-b"] {
            assert!(check_branch_name(good).is_ok(), "{good}");
        }
        for bad in [
            "", " ", "-x", "HEAD", "@", ".a", "a/.b", "a..b", "a.lock", "a.lock/b", "a b", "a~1",
            "a^", "a:b", "a?", "a*", "a[", "a\\b", "/a", "a/", "a//b", "a.", "a@{1}", "a\u{7f}",
        ] {
            assert!(check_branch_name(bad).unwrap_err().has_code("invalid-branch"), "{bad:?}");
        }
        for device in ["con", "x/NUL.txt", "com1", "a|b"] {
            assert_eq!(check_branch_name(device).is_err(), cfg!(windows), "{device}");
        }
    }

    #[test]
    fn makes_readable_branch_names() {
        for (title, slug) in [
            ("Fix login", "fix-login"),
            ("  Réparer l’écran d'accueil !  ", "reparer-l-ecran-d-accueil"),
            ("e\u{301}te\u{301}", "ete"),
            ("Straße #12", "strasse-12"),
            ("日本語", "task"),
            ("", "task"),
        ] {
            assert_eq!(branch_slug(title), slug);
        }
        let long = branch_slug(&"word ".repeat(40));
        assert!(long.len() <= 60 && !long.ends_with('-'));
        assert!(check_branch_name(&long).is_ok());
    }
}
