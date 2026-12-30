//! What a tool takes: declared once, next to the tool, as a struct.
//!
//! ```text
//! args! { RenameTask {
//!     task_id: TaskId = "The task.",
//!     name: Option<String> = "A short title.",
//! } }
//! ```
//!
//! The JSON Schema that agents see and the check of what they send both come
//! from this. A refusal says which argument is wrong and what it should be, so
//! that the next attempt is right.

use base::{Error, ProjectId, RepoId, Result, SessionId, TaskId};
use serde_json::{Map, Value, json};

pub(crate) type Values = Map<String, Value>;

pub(crate) trait Args: Sized {
    fn schema() -> Value;
    fn read(values: Values) -> Result<Self>;
}

/// A type an argument can have.
pub(crate) trait Arg: Sized {
    fn schema() -> Value;
    /// The error completes the sentence "`name` must be …".
    fn read(value: Value) -> Result<Self, String>;
    /// What it is when it was left out. `None` if it cannot be.
    fn omitted() -> Option<Self> {
        None
    }
}

macro_rules! args {
    ($(#[$meta:meta])* $name:ident { $($field:ident: $type:ty = $about:expr),* $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Debug)]
        struct $name { $($field: $type),* }

        impl $crate::args::Args for $name {
            fn schema() -> serde_json::Value {
                #[allow(unused_mut, reason = "a tool may take nothing")]
                let mut fields = $crate::args::Fields::default();
                $(fields.add::<$type>(stringify!($field), $about);)*
                fields.schema()
            }
            fn read(values: $crate::args::Values) -> base::Result<Self> {
                #[allow(unused_mut, unused_variables, reason = "a tool may take nothing")]
                let mut given =
                    $crate::args::Given::check(values, &[$(stringify!($field)),*])?;
                Ok(Self { $($field: given.take::<$type>(stringify!($field))?),* })
            }
        }
    };
}
/// An argument that is one of a few words.
macro_rules! words {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $word:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq)]
        enum $name { $($variant),+ }

        impl $crate::args::Arg for $name {
            fn schema() -> serde_json::Value {
                serde_json::json!({ "type": "string", "enum": [$($word),+] })
            }
            fn read(value: serde_json::Value) -> Result<Self, String> {
                match value.as_str() {
                    $(Some($word) => Ok(Self::$variant),)+
                    _ => Err(format!("one of {}", [$($word),+].join(", "))),
                }
            }
        }
    };
}
pub(crate) use {args, words};

/// `task_id` is `taskId` outside.
fn camel(field: &str) -> String {
    let mut parts = field.split('_');
    let mut name = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let (first, rest) = part.split_at(1);
        name.push_str(&first.to_ascii_uppercase());
        name.push_str(rest);
    }
    name
}

#[derive(Default)]
pub(crate) struct Fields {
    properties: Values,
    required: Vec<String>,
}

impl Fields {
    pub fn add<T: Arg>(&mut self, field: &str, about: &str) {
        let mut schema = T::schema();
        if !about.is_empty() {
            schema["description"] = about.into();
        }
        let name = camel(field);
        if T::omitted().is_none() {
            self.required.push(name.clone());
        }
        self.properties.insert(name, schema);
    }
    pub fn schema(self) -> Value {
        let mut schema = json!({
            "type": "object",
            "properties": self.properties,
            "additionalProperties": false,
        });
        if !self.required.is_empty() {
            schema["required"] = self.required.into();
        }
        schema
    }
}

/// Arguments whose names are all known.
pub(crate) struct Given(Values);

impl Given {
    pub fn check(values: Values, fields: &[&str]) -> Result<Self> {
        let known: Vec<String> = fields.iter().map(|field| camel(field)).collect();
        if let Some(name) = values.keys().find(|name| !known.contains(name)) {
            let name = base::clip(name, 80).text;
            return Err(wrong(if known.is_empty() {
                format!("This tool takes no arguments, not even `{name}`.")
            } else {
                format!("There is no argument `{name}`. Use {}.", known.join(", "))
            }));
        }
        Ok(Self(values))
    }

    pub fn take<T: Arg>(&mut self, field: &str) -> Result<T> {
        let name = camel(field);
        match self.0.remove(&name) {
            // Several agents write out what they leave out.
            None | Some(Value::Null) => {
                T::omitted().ok_or_else(|| wrong(format!("`{name}` is missing.")))
            }
            Some(value) => {
                T::read(value).map_err(|wanted| wrong(format!("`{name}` must be {wanted}.")))
            }
        }
    }
}

pub(crate) fn wrong(message: String) -> Error {
    Error::invalid(message).code("invalid-arguments")
}

impl<T: Arg> Arg for Option<T> {
    fn schema() -> Value {
        T::schema()
    }
    fn read(value: Value) -> Result<Self, String> {
        T::read(value).map(Some)
    }
    fn omitted() -> Option<Self> {
        Some(None)
    }
}

/// Left out means no.
impl Arg for bool {
    fn schema() -> Value {
        json!({ "type": "boolean" })
    }
    fn read(value: Value) -> Result<Self, String> {
        value.as_bool().ok_or_else(|| "true or false".into())
    }
    fn omitted() -> Option<Self> {
        Some(false)
    }
}

impl Arg for String {
    fn schema() -> Value {
        json!({ "type": "string" })
    }
    fn read(value: Value) -> Result<Self, String> {
        match value {
            Value::String(text) if !text.contains('\0') => Ok(text),
            _ => Err("text".into()),
        }
    }
}

impl<T: Arg> Arg for Vec<T> {
    fn schema() -> Value {
        json!({ "type": "array", "items": T::schema() })
    }
    fn read(value: Value) -> Result<Self, String> {
        let Value::Array(values) = value else { return Err("a list".into()) };
        let read = values.into_iter().map(T::read).collect::<Result<_, _>>();
        read.map_err(|wanted| format!("a list, each item {wanted}"))
    }
}

/// A whole number between two others.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Within<const LEAST: u64, const MOST: u64>(pub u64);

impl<const LEAST: u64, const MOST: u64> Arg for Within<LEAST, MOST> {
    fn schema() -> Value {
        json!({ "type": "integer", "minimum": LEAST, "maximum": MOST })
    }
    fn read(value: Value) -> Result<Self, String> {
        let number = value.as_u64().filter(|number| (LEAST..=MOST).contains(number));
        number.map(Self).ok_or_else(|| format!("a whole number from {LEAST} to {MOST}"))
    }
}

macro_rules! ids {
    ($($id:ident),+) => {$(
        impl Arg for $id {
            fn schema() -> Value {
                json!({ "type": "integer" })
            }
            fn read(value: Value) -> Result<Self, String> {
                value.as_i64().and_then($id::new).ok_or_else(|| "a number that is an id".into())
            }
        }
    )+};
}
ids!(ProjectId, RepoId, TaskId, SessionId);

#[cfg(test)]
mod tests {
    use super::*;

    words!(Colour { Red = "red", Blue = "blue" });
    args! { Paint {
        task_id: TaskId = "Which.",
        colour: Option<Colour> = "Red if omitted.",
        layers: Option<Within<1, 3>> = "",
        dry_run: bool = "",
        names: Option<Vec<String>> = "",
    } }

    fn refusal(values: Value) -> String {
        let Value::Object(values) = values else { panic!("an object") };
        Paint::read(values).unwrap_err().message().to_owned()
    }

    #[test]
    fn one_declaration_makes_the_schema_and_the_check() {
        let schema = Paint::schema();
        assert_eq!(schema["required"], json!(["taskId"]));
        assert_eq!(schema["properties"]["taskId"]["description"], "Which.");
        assert_eq!(schema["properties"]["colour"]["enum"], json!(["red", "blue"]));
        assert_eq!(schema["properties"]["layers"]["maximum"], 3);
        let Value::Object(values) =
            json!({ "taskId": 4, "colour": "blue", "layers": null, "names": ["a"] })
        else {
            unreachable!()
        };
        let paint = Paint::read(values).unwrap();
        assert_eq!((paint.task_id.get(), paint.colour), (4, Some(Colour::Blue)));
        assert_eq!((paint.layers, paint.dry_run), (None, false));
        assert_eq!(paint.names.unwrap(), ["a"]);
    }

    #[test]
    fn a_refusal_says_what_would_be_right() {
        assert_eq!(refusal(json!({})), "`taskId` is missing.");
        assert_eq!(refusal(json!({ "taskId": "4" })), "`taskId` must be a number that is an id.");
        let unknown = refusal(json!({ "task": 4 }));
        assert_eq!(
            unknown,
            "There is no argument `task`. Use taskId, colour, layers, dryRun, names."
        );
        let colour = refusal(json!({ "taskId": 1, "colour": "green" }));
        assert_eq!(colour, "`colour` must be one of red, blue.");
        let layers = refusal(json!({ "taskId": 1, "layers": 4 }));
        assert_eq!(layers, "`layers` must be a whole number from 1 to 3.");
        let names = refusal(json!({ "taskId": 1, "names": [1] }));
        assert_eq!(names, "`names` must be a list, each item text.");
    }
}
