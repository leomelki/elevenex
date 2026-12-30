//! Forms a tool server wants filled in, asked as plain questions.

pub use harness::form::Field;
use harness::form::Input;
use serde_json::Value;

/// More than this is a form for a page, not for a chat.
const MOST: usize = 12;

/// `None` when the form has something we cannot ask for. A form without
/// fields is only a question of yes or no.
pub fn fields(schema: &Value) -> Option<Vec<Field>> {
    let Some(properties) = schema["properties"].as_object() else {
        return schema.is_null().then(Vec::new);
    };
    if properties.len() > MOST {
        return None;
    }
    let required = |name: &str| {
        schema["required"].as_array().is_some_and(|names| names.iter().any(|one| one == name))
    };
    properties
        .iter()
        .map(|(name, field)| Field::read(name, field, required(name), Input::Exact))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn answers_get_the_types_the_server_asked_for() {
        let schema = json!({ "type": "object", "required": ["name", "count"], "properties": {
            "name": { "type": "string" },
            "count": { "type": "integer", "title": "How many" },
            "sure": { "type": "boolean" },
            "size": { "type": "string", "oneOf": [
                { "const": "s", "title": "Small" }, { "const": "l", "title": "Large" } ] },
            "tags": { "type": "array", "items": { "type": "string", "enum": ["a", "b"] } },
        } });
        let fields = fields(&schema).unwrap();
        let fill = |given: &[(&str, &[&str])]| {
            let given: Vec<_> = given
                .iter()
                .map(|(id, values)| harness::Answer {
                    question: (*id).into(),
                    values: values.iter().map(|s| (*s).into()).collect(),
                })
                .collect();
            harness::form::content(&fields, &given)
                .map(Value::Object)
                .map_err(|error| error.to_string())
        };
        let full: &[(&str, &[&str])] = &[
            ("name", &["x"]),
            ("count", &["3"]),
            ("sure", &["No"]),
            ("size", &["Large"]),
            ("tags", &["b", "a"]),
        ];
        let wanted =
            json!({ "name": "x", "count": 3, "sure": false, "size": "l", "tags": ["b", "a"] });
        assert_eq!(fill(full).unwrap(), wanted);
        assert_eq!(fill(&[("name", &["x"])]).unwrap_err(), "“How many” needs an answer.");
        let odd: &[(&str, &[&str])] = &[("name", &["x"]), ("count", &["three"])];
        assert_eq!(fill(odd).unwrap_err(), "“How many” needs a whole number.");
    }

    #[test]
    fn refuses_forms_it_cannot_ask() {
        assert!(fields(&json!({ "properties": { "x": { "type": "object" } } })).is_none());
        assert!(fields(&json!({ "properties": {} })).unwrap().is_empty());
        assert!(fields(&Value::Null).unwrap().is_empty());
    }
}
