//! What a person does in the picture of an app.

use base::{Error, Result};
use serde::{Deserialize, Serialize};

/// Places are pixels of the picture it was done in.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[serde(deny_unknown_fields)]
pub enum Input {
    Move {
        x: u16,
        y: u16,
    },
    Down {
        x: u16,
        y: u16,
        /// Left, middle, right.
        button: u8,
    },
    Up {
        x: u16,
        y: u16,
        button: u8,
    },
    Wheel {
        x: u16,
        y: u16,
        delta_x: i16,
        delta_y: i16,
    },
    /// Keys that are no text: shortcuts, arrows, modifiers.
    Key {
        /// `KeyboardEvent.code`: where it is.
        code: String,
        down: bool,
        /// The letter or digit on it, which is what shortcuts go by.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        letter: Option<char>,
    },
    Text {
        text: String,
    },
}

impl Input {
    /// They are carried out by a program that may type into windows.
    pub(crate) fn check(&self) -> Result<()> {
        let fine = match self {
            Self::Move { .. } => true,
            Self::Down { button, .. } | Self::Up { button, .. } => *button <= 2,
            Self::Wheel { delta_x, delta_y, .. } => {
                delta_x.unsigned_abs() <= 4096 && delta_y.unsigned_abs() <= 4096
            }
            Self::Key { code, letter, .. } => {
                (1..=32).contains(&code.len())
                    && code.bytes().all(|b| b.is_ascii_alphanumeric())
                    && letter.is_none_or(|letter| letter.is_ascii_alphanumeric())
            }
            Self::Text { text } => {
                !text.is_empty() && text.len() <= 1024 && !text.contains(['\0', '\n', '\r'])
            }
        };
        fine.then_some(()).ok_or_else(|| Error::invalid("The app cannot be sent this."))
    }

    pub(crate) fn lets_go(&self) -> bool {
        matches!(self, Self::Up { .. } | Self::Key { down: false, .. })
    }

    /// The kind, and the rest without anything that could be taken for a word.
    pub(crate) fn words(&self) -> (&'static str, String) {
        match self {
            Self::Move { x, y } => ("move", format!("{x} {y}")),
            Self::Down { x, y, button } => ("down", format!("{x} {y} {button}")),
            Self::Up { x, y, button } => ("up", format!("{x} {y} {button}")),
            Self::Wheel { x, y, delta_x, delta_y } => {
                ("wheel", format!("{x} {y} {delta_x} {delta_y}"))
            }
            Self::Key { code, down, letter } => {
                let letter = letter.map(|letter| format!(" {letter}")).unwrap_or_default();
                ("key", format!("{code} {}{letter}", u8::from(*down)))
            }
            Self::Text { text } => {
                ("text", text.encode_utf16().map(|unit| format!("{unit:04x}")).collect())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_but_input_gets_through() {
        let read = |text: &str| -> Option<Input> {
            serde_json::from_str::<Input>(text).ok().filter(|input| input.check().is_ok())
        };
        let key = read(r#"{"kind":"key","code":"KeyQ","down":true,"letter":"a"}"#).unwrap();
        assert_eq!(key.words(), ("key", "KeyQ 1 a".into()));
        let text = read(r#"{"kind":"text","text":"é 1"}"#).unwrap();
        assert_eq!(text.words(), ("text", "00e900200031".into()));
        for bad in [
            r#"{"kind":"key","code":"A 1\n5 still","down":true}"#,
            r#"{"kind":"key","code":"KeyA","down":true,"letter":" "}"#,
            r#"{"kind":"text","text":""}"#,
            r#"{"kind":"text","text":"a\nb"}"#,
            r#"{"kind":"down","x":1,"y":2,"button":3}"#,
            r#"{"kind":"move","x":-1,"y":2}"#,
            r#"{"kind":"move","x":1,"y":2,"more":1}"#,
            r#"{"kind":"watch"}"#,
        ] {
            assert_eq!(read(bad), None, "{bad}");
        }
    }
}
