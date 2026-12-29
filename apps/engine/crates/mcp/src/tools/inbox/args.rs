//! Bounds mirror the session service. Reject oversized lists before walking
//! them and measure text as the desktop does, in UTF-16 code units.

use crate::args::Arg;
use serde_json::{Value, json};
use session::inbox::Intent;

#[derive(Clone, Debug)]
pub(super) struct Text<const MAX: usize>(pub String);

impl<const MAX: usize> Arg for Text<MAX> {
    fn schema() -> Value {
        json!({ "type": "string", "minLength": 1, "maxLength": MAX })
    }

    fn read(value: Value) -> Result<Self, String> {
        let text = String::read(value)?;
        if text.trim().is_empty() || base::utf16_len(&text) > MAX {
            return Err(format!("1 to {MAX} characters"));
        }
        Ok(Self(text))
    }
}

#[derive(Clone, Debug)]
pub(super) struct Request(pub String);

impl Arg for Request {
    fn schema() -> Value {
        json!({ "type": "string", "pattern": "^[a-zA-Z0-9._:-]{1,128}$" })
    }

    fn read(value: Value) -> Result<Self, String> {
        let text = String::read(value)?;
        if !(1..=128).contains(&text.len())
            || !text.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
        {
            return Err(
                "1 to 128 ASCII letters, digits, dots, underscores, colons or hyphens".into()
            );
        }
        Ok(Self(text))
    }
}

#[derive(Clone, Debug)]
pub(super) struct List<T, const MAX: usize>(pub Vec<T>);

impl<T: Arg, const MAX: usize> Arg for List<T, MAX> {
    fn schema() -> Value {
        json!({ "type": "array", "items": T::schema(), "maxItems": MAX })
    }

    fn read(value: Value) -> Result<Self, String> {
        if value.as_array().is_none_or(|items| items.len() > MAX) {
            return Err(format!("a list of up to {MAX} items"));
        }
        Vec::<T>::read(value).map(Self)
    }

    fn omitted() -> Option<Self> {
        Some(Self(Vec::new()))
    }
}

impl Arg for Intent {
    fn schema() -> Value {
        json!({ "type": "string", "enum": ["inform", "question", "reply"] })
    }

    fn read(value: Value) -> Result<Self, String> {
        serde_json::from_value(value).map_err(|_| "inform, question or reply".into())
    }
}
