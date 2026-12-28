//! Arguments of the tools that are not part of `mcp`.

use base::{Error, Result};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use std::borrow::Cow;

pub fn wrong(message: impl Into<Cow<'static, str>>) -> Error {
    Error::invalid(message).code("invalid-arguments")
}
/// The parser's own words name the argument and what it should be.
pub fn read<T: DeserializeOwned>(arguments: Map<String, Value>) -> Result<T> {
    serde_json::from_value(Value::Object(arguments)).map_err(|error| wrong(format!("{error}.")))
}
pub fn within(name: &str, given: Option<u64>, usual: u64, least: u64, most: u64) -> Result<u64> {
    let given = given.unwrap_or(usual);
    if !(least..=most).contains(&given) {
        return Err(wrong(format!("`{name}` must be from {least} to {most}.")));
    }
    Ok(given)
}
