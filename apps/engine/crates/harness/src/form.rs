//! Scalar and choice fields of an MCP elicitation. The adapter checks the
//! enclosing schema, ordering, limits and consent before using these fields.

use crate::{Answer, Choice, Question};
use base::{Error, Result};
use serde_json::{Map, Value};

/// Some clients submit exact labels and string values. Others accept typed
/// answers as lines of text and allow a label to stand for any JSON value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    Exact,
    Lines,
}

#[derive(Clone, Debug)]
pub struct Field {
    pub question: Question,
    required: bool,
    kind: Kind,
    input: Input,
}

#[derive(Clone, Debug)]
enum Kind {
    Text,
    Number,
    Integer,
    Bool,
    Choice(Vec<Value>),
}

impl Field {
    pub fn read(id: &str, schema: &Value, required: bool, input: Input) -> Option<Self> {
        let title = schema["title"].as_str().unwrap_or(id);
        let text = match schema["description"].as_str() {
            Some(more) if more != title || input == Input::Exact => format!("{title}: {more}"),
            _ => title.to_owned(),
        };
        let mut question = Question { id: id.into(), text, multiple: false, choices: vec![] };
        let kind = match schema["type"].as_str()? {
            "integer" => Kind::Integer,
            "number" => Kind::Number,
            "boolean" => {
                question.choices = vec![choice("Yes"), choice("No")];
                Kind::Bool
            }
            "array" | "string" => {
                question.multiple = schema["type"] == "array";
                let options = if question.multiple { &schema["items"] } else { schema };
                let offered = offers(options, input);
                match offered {
                    Some(pairs) if !pairs.is_empty() || input == Input::Exact => {
                        let (choices, values) = pairs.into_iter().unzip();
                        question.choices = choices;
                        Kind::Choice(values)
                    }
                    None if input == Input::Lines
                        && ["enum", "oneOf", "anyOf"]
                            .iter()
                            .any(|key| options.get(*key).is_some()) =>
                    {
                        return None;
                    }
                    _ if question.multiple => return None,
                    _ => Kind::Text,
                }
            }
            _ => return None,
        };
        Some(Self { question, required, kind, input })
    }

    /// Omit an optional field left blank. Never send an unlisted answer.
    fn answer(&self, given: &[String]) -> Result<Option<Value>> {
        let Question { text, choices, multiple, .. } = &self.question;
        let wrong = |wanted: &str| Error::invalid(format!("“{text}” needs {wanted}."));
        let lines = self.input == Input::Lines;
        let mut given = given
            .iter()
            .map(|value| if lines { value.trim() } else { value.as_str() })
            .filter(|value| !lines || !value.is_empty());
        let Some(first) = given.next().filter(|first| !first.trim().is_empty()) else {
            return match (self.required, lines) {
                (false, _) => Ok(None),
                (true, true) => Err(Error::invalid(format!("Answer “{text}” first."))),
                (true, false) => Err(wrong("an answer")),
            };
        };
        let all = std::iter::once(first).chain(given);
        Ok(Some(match &self.kind {
            Kind::Text if lines => all.collect::<Vec<_>>().join("\n").into(),
            Kind::Text => first.into(),
            Kind::Integer => {
                first.trim().parse::<i64>().map_err(|_| wrong("a whole number"))?.into()
            }
            Kind::Number => first
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|number| number.is_finite())
                .ok_or_else(|| wrong("a number"))?
                .into(),
            Kind::Bool => match first {
                "Yes" => true.into(),
                "No" => false.into(),
                _ if lines && ["yes", "true"].iter().any(|s| first.eq_ignore_ascii_case(s)) => {
                    true.into()
                }
                _ if lines && ["no", "false"].iter().any(|s| first.eq_ignore_ascii_case(s)) => {
                    false.into()
                }
                _ => return Err(wrong("yes or no")),
            },
            Kind::Choice(values) => {
                let pick = |label: &str| {
                    let index = choices.iter().position(|choice| choice.label == label);
                    index
                        .and_then(|index| values.get(index))
                        .cloned()
                        .ok_or_else(|| wrong("one of the choices"))
                };
                if *multiple {
                    all.map(pick).collect::<Result<Value>>()?
                } else {
                    if !lines {
                        for other in all.skip(1) {
                            pick(other)?;
                        }
                    }
                    pick(first)?
                }
            }
        }))
    }
}

/// Convert the submitted answers using the exact schema that was shown.
pub fn content(fields: &[Field], answers: &[Answer]) -> Result<Map<String, Value>> {
    let mut content = Map::new();
    for field in fields {
        let id = &field.question.id;
        let given = answers.iter().find(|answer| answer.question == *id);
        let given = given.map(|answer| answer.values.as_slice()).unwrap_or_default();
        if let Some(value) = field.answer(given)? {
            content.insert(id.clone(), value);
        }
    }
    Ok(content)
}

fn choice(label: &str) -> Choice {
    Choice { label: label.to_owned(), detail: String::new() }
}

fn offers(schema: &Value, input: Input) -> Option<Vec<(Choice, Value)>> {
    let labeled = schema.get("oneOf").or_else(|| schema.get("anyOf"));
    let plain = schema.get("enum");
    let titled = labeled.is_some() && (input == Input::Exact || plain.is_none());
    let list = if titled { labeled? } else { plain? };
    let pairs = list.as_array()?.iter().enumerate().map(|(index, option)| {
        let (value, label) = if titled {
            (option.get("const")?, option["title"].as_str())
        } else {
            (option, schema["enumNames"][index].as_str())
        };
        if input == Input::Exact && !value.is_string() {
            return None;
        }
        Some((choice(label.or(value.as_str())?), value.clone()))
    });
    pairs.collect()
}
