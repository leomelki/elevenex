//! Checking what people and agents type.

use base::{Error, Result, utf16_len};

/// One line of text, trimmed. Lengths count as they do in the clients.
pub(crate) fn line(text: &str, longest: usize, what: &str) -> Result<String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(Error::invalid(format!("Enter {what}.")).code("missing-text"));
    }
    if text.contains(char::is_control) {
        return Err(Error::invalid(format!("Use a single line for {what}.")).code("invalid-text"));
    }
    limited(text, longest, what)
}

pub(crate) fn limited(text: &str, longest: usize, what: &str) -> Result<String> {
    if utf16_len(text) > longest {
        let message = format!("Shorten {what} to at most {longest} characters.");
        return Err(Error::too_large(message).code("text-too-long"));
    }
    Ok(text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::line;

    #[test]
    fn counts_like_the_clients_and_keeps_to_one_line() {
        assert_eq!(line("  Fix login ", 9, "a name").unwrap(), "Fix login");
        assert!(line("😀😀", 3, "a name").unwrap_err().has_code("text-too-long"));
        assert!(line(" \n", 9, "a name").unwrap_err().has_code("missing-text"));
        assert!(line("a\nb", 9, "a name").unwrap_err().has_code("invalid-text"));
    }
}
