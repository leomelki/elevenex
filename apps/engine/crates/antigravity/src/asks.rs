//! Permissions and questions, in both directions.

use base::{Error, Result};
use harness::{Answer, AskKind, Choice, Decision, Json, Question};
use serde_json::{Map, Value, json};

use crate::{connection::text, tools::describe};

/// How the answer has to be phrased.
#[derive(Clone, Debug, PartialEq)]
pub enum Reply {
    Permission(Permission),
    Form(Vec<Field>),
    /// A form we cannot show.
    None,
}

/// The agent's own ids for the choices it offers. They differ between tools.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Permission {
    once: Option<String>,
    always: Option<String>,
    reject: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Field {
    key: String,
    /// Where an answer in the person's own words goes.
    other: Option<String>,
    multiple: bool,
    kind: FieldKind,
}
#[derive(Clone, Debug, PartialEq)]
enum FieldKind {
    /// Label and the value it stands for.
    Choice(Vec<(String, Value)>),
    Text,
    Number,
}

impl Permission {
    pub fn read(params: &Value) -> Self {
        let options = params["options"].as_array().into_iter().flatten();
        let mut found = Self::default();
        for option in options {
            let place = match option["kind"].as_str() {
                Some("allow_once") => &mut found.once,
                Some("allow_always") => &mut found.always,
                Some("reject_once") => &mut found.reject,
                _ => continue,
            };
            *place = option["optionId"].as_str().map(str::to_owned);
        }
        found
    }
    /// Let this one call through. Never remembered.
    pub fn allow(&self) -> Option<Value> {
        self.once.as_deref().map(selected)
    }
}

fn selected(option: &str) -> Value {
    json!({ "outcome": { "outcome": "selected", "optionId": option } })
}

pub fn permission(params: &Value) -> (AskKind, Reply) {
    let options = Permission::read(params);
    let call = &params["toolCall"];
    let tool = describe(&text(&call["name"]), call["rawInput"].clone());
    let summary = call["rawInput"]["toolSummary"].as_str().unwrap_or_default();
    let kind = AskKind::Permission {
        title: tool.title.into_owned(),
        description: summary.to_owned(),
        input: Json::from_value(&tool.input),
        can_always: options.always.is_some(),
    };
    (kind, Reply::Permission(options))
}

/// A form is a JSON schema. Each question has a field `q1`, `q2`, …, and next
/// to it `q1_other` for an answer that is not among the choices.
pub fn form(params: &Value) -> (AskKind, Reply) {
    let message = text(&params["message"]);
    let unsupported = || (AskKind::Unsupported { message: message.clone() }, Reply::None);
    let Some(properties) = params["requestedSchema"]["properties"].as_object() else {
        return unsupported();
    };
    let is_other = |key: &str| key.strip_suffix("_other").is_some_and(|k| properties.contains_key(k));
    let mut keys: Vec<_> = properties.keys().filter(|key| !is_other(key)).collect();
    // `q10` comes after `q9`.
    keys.sort_by_key(|key| {
        let digits = key.trim_start_matches(|c: char| !c.is_ascii_digit());
        (digits.parse().unwrap_or(u64::MAX), *key)
    });
    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for key in keys {
        let property = &properties[key];
        let Some((multiple, kind)) = field(property) else { return unsupported() };
        let choices = match &kind {
            FieldKind::Choice(choices) => choices.as_slice(),
            _ => &[],
        };
        let choice = |(label, _): &(String, Value)| Choice {
            label: label.clone(),
            detail: String::new(),
        };
        questions.push(Question {
            id: key.clone(),
            text: property["title"].as_str().map_or_else(|| key.clone(), str::to_owned),
            multiple,
            choices: choices.iter().map(choice).collect(),
        });
        let other = Some(format!("{key}_other")).filter(|other| properties.contains_key(other));
        fields.push(Field { key: key.clone(), other, multiple, kind });
    }
    if questions.is_empty() {
        return unsupported();
    }
    // One question speaks for itself.
    let message = if questions.len() == 1 { String::new() } else { message };
    (AskKind::Questions { message, questions, blocking: true }, Reply::Form(fields))
}

fn field(property: &Value) -> Option<(bool, FieldKind)> {
    let choices = |list: &Value| -> Option<FieldKind> {
        let titled = list["oneOf"].as_array().or_else(|| list["anyOf"].as_array());
        let choice = |choice: &Value| {
            let value = choice["const"].clone();
            let label = choice["title"].as_str().or_else(|| value.as_str()).map(str::to_owned);
            Some((label?, value))
        };
        let plain = |value: &Value| Some((value.as_str()?.to_owned(), value.clone()));
        let choices: Option<Vec<_>> = match titled {
            Some(titled) => titled.iter().map(choice).collect(),
            None => list["enum"].as_array()?.iter().map(plain).collect(),
        };
        choices.map(FieldKind::Choice)
    };
    match property["type"].as_str()? {
        "string" => Some((false, choices(property).unwrap_or(FieldKind::Text))),
        "array" => Some((true, choices(&property["items"])?)),
        "boolean" => {
            let yes_no = [("Yes", true), ("No", false)];
            let yes_no = yes_no.map(|(label, value)| (label.to_owned(), value.into()));
            Some((false, FieldKind::Choice(yes_no.into())))
        }
        "number" | "integer" => Some((false, FieldKind::Number)),
        _ => None,
    }
}

pub fn answer(reply: &Reply, decision: Decision) -> Result<Value> {
    let wrong = || Error::invalid("That is not an answer to this question.").code("wrong-answer");
    match (reply, decision) {
        (Reply::Permission(options), Decision::Approve { always }) => {
            let option = options.always.as_deref().filter(|_| always);
            option.or(options.once.as_deref()).map(selected).ok_or_else(wrong)
        }
        (Reply::Permission(options), Decision::Deny { .. } | Decision::Decline) => {
            Ok(options.reject.as_deref().map_or_else(|| cancelled(reply), selected))
        }
        (Reply::Form(_) | Reply::None, Decision::Decline | Decision::Deny { .. }) => {
            Ok(json!({ "action": "decline" }))
        }
        (Reply::Form(fields), Decision::Answers(answers)) => {
            let content = fill(fields, &answers).ok_or_else(wrong)?;
            Ok(json!({ "action": "accept", "content": content }))
        }
        _ => Err(wrong()),
    }
}

/// What the protocol wants when the question no longer matters.
pub fn cancelled(reply: &Reply) -> Value {
    match reply {
        Reply::Permission(_) => json!({ "outcome": { "outcome": "cancelled" } }),
        _ => json!({ "action": "cancel" }),
    }
}

fn fill(fields: &[Field], answers: &[Answer]) -> Option<Value> {
    let mut content = Map::new();
    for answer in answers {
        let field = fields.iter().find(|field| field.key == answer.question)?;
        let (mut chosen, mut own) = (Vec::new(), Vec::new());
        for value in &answer.values {
            match &field.kind {
                FieldKind::Text => chosen.push(value.as_str().into()),
                FieldKind::Number => chosen.push(value.trim().parse::<f64>().ok()?.into()),
                FieldKind::Choice(choices) => {
                    match choices.iter().find(|(label, _)| label == value) {
                        Some((_, value)) => chosen.push(value.clone()),
                        None => own.push(value.as_str()),
                    }
                }
            }
        }
        if !own.is_empty() {
            content.insert(field.other.clone()?, own.join(", ").into());
        }
        if field.multiple {
            content.insert(field.key.clone(), chosen.into());
        } else if let Some(value) = chosen.into_iter().next() {
            content.insert(field.key.clone(), value);
        }
    }
    Some(content.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answers(values: &[(&str, &[&str])]) -> Decision {
        let answer = |(id, values): &(&str, &[&str])| Answer {
            question: (*id).into(),
            values: values.iter().map(|value| (*value).into()).collect(),
        };
        Decision::Answers(values.iter().map(answer).collect())
    }

    #[test]
    fn a_form_becomes_questions_and_back() {
        let options = json!([{ "const": "1", "title": "Red" }, { "const": "2", "title": "Blue" }]);
        let other = json!({ "type": "string" });
        let params = json!({ "message": "2 questions", "requestedSchema": { "properties": {
            "q10": { "type": "integer", "title": "How many?" },
            "q1": { "type": "string", "title": "Which?", "oneOf": options }, "q1_other": other,
            "q2": { "type": "array", "title": "All?", "items": { "anyOf": options } },
            "q2_other": other,
        }}});
        let (kind, reply) = form(&params);
        let AskKind::Questions { questions, .. } = kind else { panic!("{kind:?}") };
        let asked: Vec<_> = questions.iter().map(|q| (q.text.as_str(), q.multiple)).collect();
        assert_eq!(asked, [("Which?", false), ("All?", true), ("How many?", false)]);
        let given = answers(&[("q1", &["Blue"]), ("q2", &["Red", "Green"]), ("q10", &["3"])]);
        let content = answer(&reply, given).unwrap()["content"].clone();
        let expected = json!({ "q1": "2", "q2": ["1"], "q2_other": "Green", "q10": 3.0 });
        assert_eq!(content, expected);
        assert!(answer(&reply, answers(&[("q9", &["x"])])).is_err());
        assert!(answer(&reply, answers(&[("q10", &["many"])])).is_err());
        assert_eq!(answer(&reply, Decision::Decline).unwrap()["action"], "decline");
    }

    #[test]
    fn unknown_forms_can_only_be_declined() {
        let schema = json!({ "properties": { "a": { "type": "object" } } });
        let (kind, reply) = form(&json!({ "message": "Odd", "requestedSchema": schema }));
        assert_eq!(kind, AskKind::Unsupported { message: "Odd".into() });
        assert!(answer(&reply, answers(&[])).is_err());
        assert_eq!(answer(&reply, Decision::Decline).unwrap()["action"], "decline");
    }

    #[test]
    fn permissions_use_the_agents_own_option_ids() {
        let params = json!({
            "toolCall": { "name": "run_command", "rawInput": { "CommandLine": "ls" } },
            "options": [{ "optionId": "yes", "kind": "allow_once" },
                        { "optionId": "no", "kind": "reject_once" }],
        });
        let (kind, reply) = permission(&params);
        let AskKind::Permission { input, can_always, .. } = kind else { panic!() };
        assert_eq!((input.value()["command"].as_str(), can_always), (Some("ls"), false));
        let option = |decision| answer(&reply, decision).unwrap()["outcome"]["optionId"].clone();
        assert_eq!(option(Decision::Approve { always: true }), "yes");
        assert_eq!(option(Decision::Deny { reason: None }), "no");
    }
}
