//! Forms a tool server wants filled in, asked as plain questions.

use base::{Error, Result};
use harness::{Choice, Question};
use serde_json::{Map, Value};

/// More than this is a form for a page, not for a chat.
const MOST: usize = 12;

#[derive(Clone, Debug)]
pub struct Field {
    pub question: Question,
    required: bool,
    kind: Kind,
}
#[derive(Clone, Debug)]
enum Kind {
    Text,
    Number {
        whole: bool,
    },
    YesNo,
    /// What to send for each choice, in the same order.
    Choice(Vec<Value>),
}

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
    properties.iter().map(|(name, field)| read(name, field, required(name))).collect()
}

fn read(name: &str, schema: &Value, required: bool) -> Option<Field> {
    let options = |schema: &Value| -> Option<(Vec<Choice>, Vec<Value>)> {
        let titled = schema["oneOf"].as_array().or(schema["anyOf"].as_array());
        let plain = schema["enum"].as_array();
        let choice = |label: &str| Choice { label: label.to_owned(), detail: String::new() };
        Some(match (titled, plain) {
            (Some(titled), _) => titled
                .iter()
                .map(|one| {
                    let value = one["const"].as_str()?;
                    Some((choice(one["title"].as_str().unwrap_or(value)), value.into()))
                })
                .collect::<Option<Vec<_>>>()?
                .into_iter()
                .unzip(),
            (None, Some(plain)) => plain
                .iter()
                .enumerate()
                .map(|(index, value)| {
                    let value = value.as_str()?;
                    let label = schema["enumNames"][index].as_str().unwrap_or(value);
                    Some((choice(label), value.into()))
                })
                .collect::<Option<Vec<_>>>()?
                .into_iter()
                .unzip(),
            (None, None) => return None,
        })
    };
    let mut multiple = false;
    let (kind, choices) = match schema["type"].as_str()? {
        "array" => {
            multiple = true;
            let (choices, values) = options(&schema["items"])?;
            (Kind::Choice(values), choices)
        }
        "string" => match options(schema) {
            Some((choices, values)) => (Kind::Choice(values), choices),
            None => (Kind::Text, Vec::new()),
        },
        "number" => (Kind::Number { whole: false }, Vec::new()),
        "integer" => (Kind::Number { whole: true }, Vec::new()),
        "boolean" => {
            let choice = |label: &str| Choice { label: label.into(), detail: String::new() };
            (Kind::YesNo, vec![choice("Yes"), choice("No")])
        }
        _ => return None,
    };
    let title = schema["title"].as_str().unwrap_or(name);
    let text = match schema["description"].as_str() {
        Some(more) => format!("{title}: {more}"),
        None => title.to_owned(),
    };
    Some(Field {
        question: Question { id: name.to_owned(), text, multiple, choices },
        required,
        kind,
    })
}

/// The filled-in form, with each value in the type the server asked for.
pub fn content<'a>(
    fields: &[Field],
    answers: impl Fn(&str) -> &'a [String],
) -> Result<Map<String, Value>> {
    let mut content = Map::new();
    for field in fields {
        let Question { id, text, multiple, choices } = &field.question;
        let given = answers(id);
        let wrong = |what: &str| Err(Error::invalid(format!("“{text}” needs {what}.")));
        let Some(first) = given.first().filter(|first| !first.trim().is_empty()) else {
            if field.required {
                return wrong("an answer");
            }
            continue;
        };
        let value = match &field.kind {
            Kind::Text => first.as_str().into(),
            Kind::YesNo if first == "Yes" => true.into(),
            Kind::YesNo if first == "No" => false.into(),
            Kind::YesNo => return wrong("yes or no"),
            Kind::Number { whole: true } => match first.trim().parse::<i64>() {
                Ok(number) => number.into(),
                Err(_) => return wrong("a whole number"),
            },
            Kind::Number { whole: false } => match first.trim().parse::<f64>() {
                Ok(number) if number.is_finite() => number.into(),
                _ => return wrong("a number"),
            },
            Kind::Choice(values) => {
                let pick = |label: &String| {
                    let index = choices.iter().position(|choice| choice.label == *label)?;
                    values.get(index).cloned()
                };
                let Some(picked) = given.iter().map(pick).collect::<Option<Vec<_>>>() else {
                    return wrong("one of the listed answers");
                };
                if *multiple { Value::Array(picked) } else { picked[0].clone() }
            }
        };
        content.insert(id.clone(), value);
    }
    Ok(content)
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
            let given: Vec<(String, Vec<String>)> = given
                .iter()
                .map(|(id, values)| {
                    ((*id).to_owned(), values.iter().map(|v| (*v).to_owned()).collect())
                })
                .collect();
            content(&fields, |id| {
                given.iter().find(|(name, _)| name == id).map_or(&[], |(_, values)| values)
            })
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
