use serde::{Serialize, Serializer, de::DeserializeOwned};
use serde_json::{Value, value::RawValue};
use std::{fmt, sync::Arc};

/// JSON kept as text and parsed when looked at.
///
/// Tool inputs and results make up most of a transcript and are rarely read
/// again. As text they take a fraction of the memory of a parsed tree.
#[derive(Clone, PartialEq, Eq)]
pub struct Json(Arc<str>);

impl Json {
    pub fn from_value(value: &Value) -> Self {
        Self(value.to_string().into())
    }
    pub fn from_raw(raw: &RawValue) -> Self {
        Self(raw.get().into())
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    /// `Null` if the stored text is somehow not JSON.
    pub fn value(&self) -> Value {
        serde_json::from_str(&self.0).unwrap_or(Value::Null)
    }
    pub fn read<T: DeserializeOwned>(&self) -> Option<T> {
        serde_json::from_str(&self.0).ok()
    }
}

impl Default for Json {
    fn default() -> Self {
        Self("null".into())
    }
}
impl fmt::Debug for Json {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(base::clip(&self.0, 200).text)
    }
}
impl Serialize for Json {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        // Embeds the text as is. `value()` covers the impossible invalid case.
        match serde_json::from_str::<&RawValue>(&self.0) {
            Ok(raw) => raw.serialize(ser),
            Err(_) => ser.serialize_none(),
        }
    }
}
