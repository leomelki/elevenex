//! Decisions Claude Code asks for, and the answers in the form it expects.

use crate::words;
use base::{Error, Millis, Result};
use harness::{Answer, Ask, AskKind, Choice, Decision, Json, Question, tool};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json, value::RawValue};
use std::{borrow::Cow, sync::Arc};

/// A question on its way to a person, with what is needed to answer it.
pub struct Pending {
    pub ask: Ask,
    reply: Form,
}

enum Form {
    Tool {
        input: Json,
        /// What to remember for "always".
        rules: Vec<Value>,
    },
    Plan {
        input: Json,
    },
    Questions {
        input: Json,
        /// By question id. The answer names a question by its text.
        texts: Vec<String>,
    },
    Fields(Vec<Field>),
    /// Yes or no to a tool server.
    Consent,
    /// Can only be declined.
    Unanswerable,
}

#[derive(Deserialize)]
struct ToolRequest<'a> {
    #[serde(borrow)]
    tool_name: Cow<'a, str>,
    #[serde(borrow)]
    input: &'a RawValue,
    tool_use_id: Option<&'a str>,
    agent_id: Option<&'a str>,
    permission_suggestions: Option<Vec<Value>>,
    suppress_always_allow_rule: Option<bool>,
    #[serde(borrow)]
    title: Option<Cow<'a, str>>,
    #[serde(borrow)]
    display_name: Option<Cow<'a, str>>,
    #[serde(borrow)]
    description: Option<Cow<'a, str>>,
    #[serde(borrow)]
    decision_reason: Option<Cow<'a, str>>,
}

#[derive(Deserialize)]
struct Elicitation<'a> {
    #[serde(borrow)]
    mcp_server_name: Cow<'a, str>,
    #[serde(borrow)]
    message: Option<Cow<'a, str>>,
    mode: Option<&'a str>,
    #[serde(borrow)]
    url: Option<Cow<'a, str>>,
    requested_schema: Option<Value>,
    property_order: Option<Vec<String>>,
    #[serde(borrow)]
    title: Option<Cow<'a, str>>,
    #[serde(borrow)]
    description: Option<Cow<'a, str>>,
}

/// `None` for requests that are not questions, or not understood.
pub fn read(id: &str, request: &RawValue) -> Option<Pending> {
    #[derive(Deserialize)]
    struct Head<'a> {
        subtype: &'a str,
    }
    let head: Head<'_> = serde_json::from_str(request.get()).ok()?;
    match head.subtype {
        "can_use_tool" => Some(tool(id, serde_json::from_str(request.get()).ok()?)),
        "elicitation" => Some(elicitation(id, serde_json::from_str(request.get()).ok()?)),
        _ => None,
    }
}

fn tool(id: &str, request: ToolRequest<'_>) -> Pending {
    let input = Json::from_raw(request.input);
    let (kind, reply) = match &*request.tool_name {
        "AskUserQuestion" => questions(input),
        "ExitPlanMode" => {
            #[derive(Deserialize)]
            struct Plan {
                plan: Option<String>,
            }
            let text = input.read::<Plan>().and_then(|input| input.plan).unwrap_or_default();
            (AskKind::Plan { text }, Form::Plan { input })
        }
        name => {
            let suggestions = request.permission_suggestions.unwrap_or_default();
            let rules = if request.suppress_always_allow_rule == Some(true) {
                vec![]
            } else {
                narrowest(suggestions)
            };
            let known = tool::classify(name, input.value());
            let title = request.title.map(Cow::into_owned).unwrap_or_else(|| {
                let name = request.display_name.as_deref().unwrap_or(&known.title);
                format!("Allow {name}?")
            });
            let mut description = String::new();
            for text in [request.description, request.decision_reason].into_iter().flatten() {
                crate::reader::join(&mut description, words::plain(&text).trim());
            }
            let kind = AskKind::Permission {
                title,
                description,
                input: Json::from_value(&known.input),
                can_always: !rules.is_empty(),
            };
            (kind, Form::Tool { input, rules })
        }
    };
    let ask = Ask {
        id: id.into(),
        at: Millis::now(),
        kind,
        call_id: request.tool_use_id.map(Arc::from),
        agent_id: request.agent_id.map(Arc::from),
    };
    Pending { ask, reply }
}

/// Claude Code offers several ways to stop asking, from "this command" to "all
/// edits in this conversation". A rule for the command is enough when there is
/// one; the person did not agree to more.
fn narrowest(suggestions: Vec<Value>) -> Vec<Value> {
    let (rules, wider): (Vec<_>, Vec<_>) =
        suggestions.into_iter().partition(|suggestion| suggestion["type"] == "addRules");
    if rules.is_empty() { wider } else { rules }
}

fn questions(input: Json) -> (AskKind, Form) {
    #[derive(Deserialize)]
    struct Input {
        questions: Vec<Asked>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Asked {
        question: String,
        multi_select: Option<bool>,
        #[serde(default)]
        options: Vec<Offered>,
    }
    #[derive(Deserialize)]
    struct Offered {
        label: String,
        description: Option<String>,
    }
    let asked = input.read::<Input>().map(|input| input.questions).unwrap_or_default();
    let texts = asked.iter().map(|question| question.question.clone()).collect();
    let questions = asked
        .into_iter()
        .enumerate()
        .map(|(index, asked)| Question {
            id: index.to_string(),
            text: asked.question,
            multiple: asked.multi_select == Some(true),
            choices: asked
                .options
                .into_iter()
                .map(|offered| Choice {
                    label: offered.label,
                    detail: offered.description.unwrap_or_default(),
                })
                .collect(),
        })
        .collect();
    let kind = AskKind::Questions { message: String::new(), questions, blocking: true };
    (kind, Form::Questions { input, texts })
}

fn elicitation(id: &str, request: Elicitation<'_>) -> Pending {
    let message = request.message.as_deref().unwrap_or_default().trim().to_owned();
    let unsupported = |message: &str| {
        let message =
            if message.is_empty() { "A tool server asked for something." } else { message };
        (AskKind::Unsupported { message: message.to_owned() }, Form::Unanswerable)
    };
    let (kind, reply) =
        match (request.mode.unwrap_or("form"), request.url, request.requested_schema) {
            ("url", Some(url), _) if url.starts_with("https://") || url.starts_with("http://") => {
                (AskKind::Link { message, url: url.into_owned() }, Form::Consent)
            }
            ("form", None, Some(schema)) => match fields(&schema, request.property_order) {
                Some(fields) if !fields.is_empty() => {
                    let questions = fields.iter().map(Field::question).collect();
                    (
                        AskKind::Questions { message, questions, blocking: true },
                        Form::Fields(fields),
                    )
                }
                // An explicitly empty form is a request for a yes.
                Some(_) if !message.is_empty() => {
                    let (title, mut description) = match request.title {
                        Some(title) => (title.into_owned(), message),
                        None => (message, String::new()),
                    };
                    if let Some(more) = request.description {
                        crate::reader::join(&mut description, &more);
                    }
                    let source = request.mcp_server_name.into_owned();
                    (AskKind::Confirm { title, source, description }, Form::Consent)
                }
                _ => unsupported(&message),
            },
            _ => unsupported(&message),
        };
    let ask = Ask { id: id.into(), at: Millis::now(), kind, call_id: None, agent_id: None };
    Pending { ask, reply }
}

/// One value a tool server asks for.
struct Field {
    id: String,
    text: String,
    required: bool,
    value: Kind,
}
enum Kind {
    Text,
    Number,
    Integer,
    Bool,
    One(Vec<Offer>),
    Many(Vec<Offer>),
}
struct Offer {
    label: String,
    value: Value,
}

/// `None` if any part of the form cannot be shown as a list of questions.
fn fields(schema: &Value, order: Option<Vec<String>>) -> Option<Vec<Field>> {
    const KNOWN: [&str; 7] = [
        "type",
        "properties",
        "required",
        "additionalProperties",
        "title",
        "description",
        "$schema",
    ];
    let schema =
        schema.as_object().filter(|schema| schema.get("type") == Some(&json!("object")))?;
    // A constraint across fields could make every answer we send wrong.
    if schema.keys().any(|key| !KNOWN.contains(&key.as_str())) {
        return None;
    }
    let properties = schema.get("properties")?.as_object()?;
    let required: Vec<&str> = match schema.get("required") {
        Some(names) => names.as_array()?.iter().map(Value::as_str).collect::<Option<_>>()?,
        None => vec![],
    };
    if required.iter().any(|name| !properties.contains_key(*name)) {
        return None;
    }
    // JSON objects are unordered here; the request says what order was meant.
    let mut names: Vec<&String> = properties.keys().collect();
    if let Some(order) = order {
        names.sort_by_key(|name| order.iter().position(|known| known == *name));
    }
    names
        .into_iter()
        .map(|name| Field::read(name, &properties[name], required.contains(&name.as_str())))
        .collect()
}

impl Field {
    fn read(id: &str, schema: &Value, required: bool) -> Option<Self> {
        let value = match schema["type"].as_str()? {
            "string" => match offers(schema)? {
                offers if offers.is_empty() => Kind::Text,
                offers => Kind::One(offers),
            },
            "number" => Kind::Number,
            "integer" => Kind::Integer,
            "boolean" => Kind::Bool,
            "array" => Kind::Many(offers(&schema["items"]).filter(|offers| !offers.is_empty())?),
            _ => return None,
        };
        let title = schema["title"].as_str().unwrap_or(id);
        let text = match schema["description"].as_str() {
            Some(description) if description != title => format!("{title}: {description}"),
            _ => title.to_owned(),
        };
        Some(Self { id: id.to_owned(), text, required, value })
    }

    fn question(&self) -> Question {
        let choice = |label: &str| Choice { label: label.to_owned(), detail: String::new() };
        let choices = match &self.value {
            Kind::Bool => vec![choice("Yes"), choice("No")],
            Kind::One(offers) | Kind::Many(offers) => {
                offers.iter().map(|offer| choice(&offer.label)).collect()
            }
            Kind::Text | Kind::Number | Kind::Integer => vec![],
        };
        Question {
            id: self.id.clone(),
            text: self.text.clone(),
            multiple: matches!(self.value, Kind::Many(_)),
            choices,
        }
    }

    /// `None` when it was left empty.
    fn answer(&self, given: &[String]) -> Result<Option<Value>> {
        let given: Vec<&str> =
            given.iter().map(|value| value.trim()).filter(|value| !value.is_empty()).collect();
        let Some(first) = given.first() else {
            if self.required {
                return Err(Error::invalid(format!("Answer “{}” first.", self.text)));
            }
            return Ok(None);
        };
        let wrong = |wanted: &str| Error::invalid(format!("“{}” needs {wanted}.", self.text));
        let pick = |offers: &[Offer], label: &str| {
            let offer = offers.iter().find(|offer| offer.label == label);
            offer.map(|offer| offer.value.clone()).ok_or_else(|| wrong("one of the choices"))
        };
        Ok(Some(match &self.value {
            Kind::Text => json!(given.join("\n")),
            Kind::Integer => json!(first.parse::<i64>().map_err(|_| wrong("a whole number"))?),
            Kind::Number => {
                let number = first.parse::<f64>().ok().filter(|number| number.is_finite());
                json!(number.ok_or_else(|| wrong("a number"))?)
            }
            Kind::Bool => match first.to_ascii_lowercase().as_str() {
                "yes" | "true" => json!(true),
                "no" | "false" => json!(false),
                _ => return Err(wrong("yes or no")),
            },
            Kind::One(offers) => pick(offers, first)?,
            Kind::Many(offers) => {
                given.iter().map(|label| pick(offers, label)).collect::<Result<Value>>()?
            }
        }))
    }
}

/// The values a string may have, if they are listed. `None` for forms of
/// listing we do not know.
fn offers(schema: &Value) -> Option<Vec<Offer>> {
    if let Some(values) = schema.get("enum") {
        let names = schema.get("enumNames").and_then(Value::as_array);
        return values
            .as_array()?
            .iter()
            .enumerate()
            .map(|(index, value)| {
                let label = names.and_then(|names| names.get(index)?.as_str()).or(value.as_str())?;
                Some(Offer { label: label.to_owned(), value: value.clone() })
            })
            .collect();
    }
    let Some(options) = schema.get("oneOf").or_else(|| schema.get("anyOf")) else {
        return Some(vec![]);
    };
    options
        .as_array()?
        .iter()
        .map(|option| {
            let value = option.get("const")?;
            let label = option["title"].as_str().or(value.as_str())?;
            Some(Offer { label: label.to_owned(), value: value.clone() })
        })
        .collect()
}

impl Pending {
    /// The response for Claude Code. `mode` is the permission mode to use once
    /// a plan is approved. An error leaves the question open.
    pub fn answer(&self, decision: &Decision, mode: &str) -> Result<Json> {
        let value = match (&self.reply, decision) {
            (Form::Tool { rules, .. }, Decision::Approve { always: true }) if rules.is_empty() => {
                return Err(Error::invalid("This can only be approved once."));
            }
            (Form::Tool { input, rules }, Decision::Approve { always }) => {
                return Allowed::json(input, always.then(|| rules.clone()));
            }
            (Form::Plan { input }, Decision::Approve { .. }) => {
                let mode = json!({ "type": "setMode", "mode": mode, "destination": "session" });
                return Allowed::json(input, Some(vec![mode]));
            }
            (Form::Plan { .. }, Decision::Deny { reason }) => {
                deny(reason, "The user did not approve this plan. Ask what to change.")
            }
            (Form::Tool { .. }, Decision::Deny { reason }) => {
                deny(reason, "The user declined this tool use.")
            }
            (Form::Questions { input, texts }, Decision::Answers(answers)) => {
                let mut input = input.value();
                input["answers"] = Value::Object(by_text(texts, answers)?);
                json!({ "behavior": "allow", "updatedInput": input })
            }
            (Form::Questions { .. }, Decision::Decline) => {
                deny(&None, "The user dismissed these questions without answering.")
            }
            (Form::Questions { .. }, Decision::Deny { reason }) => {
                deny(reason, "The user declined to answer.")
            }
            (Form::Fields(fields), Decision::Answers(answers)) => {
                let mut content = Map::new();
                for field in fields {
                    let given = answers.iter().find(|answer| answer.question == field.id);
                    let given = given.map(|answer| answer.values.as_slice()).unwrap_or_default();
                    if let Some(value) = field.answer(given)? {
                        content.insert(field.id.clone(), value);
                    }
                }
                json!({ "action": "accept", "content": content })
            }
            (Form::Consent, Decision::Approve { .. }) => {
                json!({ "action": "accept", "content": {} })
            }
            (
                Form::Fields(_) | Form::Consent | Form::Unanswerable,
                Decision::Decline | Decision::Deny { .. },
            ) => json!({ "action": "decline" }),
            _ => return Err(Error::invalid("That is not an answer to this question.")),
        };
        Ok(Json::from_value(&value))
    }
}

/// Returns the input exactly as it came, so that nothing about the call can
/// seem to have been edited.
#[derive(Serialize)]
struct Allowed<'a> {
    behavior: &'static str,
    #[serde(rename = "updatedInput")]
    input: &'a Json,
    #[serde(rename = "updatedPermissions", skip_serializing_if = "Option::is_none")]
    rules: Option<Vec<Value>>,
}
impl Allowed<'_> {
    fn json(input: &Json, rules: Option<Vec<Value>>) -> Result<Json> {
        let allowed = Allowed { behavior: "allow", input, rules };
        Ok(Json::from_raw(&serde_json::value::to_raw_value(&allowed)?))
    }
}

fn deny(reason: &Option<String>, default: &str) -> Value {
    let reason = reason.as_deref().filter(|reason| !reason.trim().is_empty());
    json!({ "behavior": "deny", "message": reason.unwrap_or(default) })
}

fn by_text(texts: &[String], answers: &[Answer]) -> Result<Map<String, Value>> {
    let mut given = Map::new();
    for answer in answers {
        let text = answer.question.parse::<usize>().ok().and_then(|index| texts.get(index));
        let text = text.ok_or_else(|| Error::invalid("That question was not asked."))?;
        given.insert(text.clone(), answer.values.join(", ").into());
    }
    if given.is_empty() {
        return Err(Error::invalid("Answer at least one question."));
    }
    Ok(given)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pending(request: Value) -> Pending {
        let raw = serde_json::value::to_raw_value(&request).unwrap();
        read("r1", &raw).unwrap()
    }
    fn answers(values: &[(&str, &[&str])]) -> Decision {
        let answer = |(question, values): &(&str, &[&str])| Answer {
            question: (*question).to_owned(),
            values: values.iter().map(|value| (*value).to_owned()).collect(),
        };
        Decision::Answers(values.iter().map(answer).collect())
    }
    fn reply(ask: &Pending, decision: &Decision) -> Value {
        ask.answer(decision, "acceptEdits").unwrap().value()
    }
    const ONCE: Decision = Decision::Approve { always: false };
    const ALWAYS: Decision = Decision::Approve { always: true };

    #[test]
    fn always_remembers_no_more_than_the_command() {
        let rule = json!({ "type": "addRules", "rules": [{ "toolName": "Bash" }] });
        let mode = json!({ "type": "setMode", "mode": "acceptEdits" });
        let mut request = json!({
            "subtype": "can_use_tool", "tool_name": "Bash", "input": { "command": "touch a" },
            "tool_use_id": "t1", "permission_suggestions": [mode, rule],
        });
        let ask = pending(request.clone());
        let allowed = reply(&ask, &ALWAYS);
        assert_eq!(allowed["updatedPermissions"], json!([rule]));
        assert_eq!(allowed["updatedInput"], json!({ "command": "touch a" }));
        assert!(reply(&ask, &ONCE).get("updatedPermissions").is_none());

        // Accepting all edits is the only thing offered for an edit.
        request["permission_suggestions"] = json!([mode]);
        let ask = pending(request.clone());
        let allowed = reply(&ask, &ALWAYS);
        assert_eq!(allowed["updatedPermissions"], json!([mode]));

        request["suppress_always_allow_rule"] = json!(true);
        let ask = pending(request);
        assert!(matches!(ask.ask.kind, AskKind::Permission { can_always: false, .. }));
        assert!(ask.answer(&ALWAYS, "default").is_err());
    }

    #[test]
    fn answers_questions_by_their_text() {
        let ask = pending(json!({
            "subtype": "can_use_tool", "tool_name": "AskUserQuestion", "tool_use_id": "t1",
            "input": { "questions": [
                { "question": "Which?", "options": [{ "label": "A", "description": "first" }] },
                { "question": "Any?", "multiSelect": true, "options": [] },
            ] },
        }));
        let AskKind::Questions { questions, .. } = &ask.ask.kind else { panic!() };
        assert_eq!(
            (questions[0].choices[0].detail.as_str(), questions[1].multiple),
            ("first", true)
        );
        let given = answers(&[("0", &["A"]), ("1", &["X", "Y"])]);
        let given = reply(&ask, &given);
        assert_eq!(given["updatedInput"]["answers"], json!({ "Which?": "A", "Any?": "X, Y" }));
        assert_eq!(given["updatedInput"]["questions"][0]["question"], "Which?");
        assert_eq!(reply(&ask, &Decision::Decline)["behavior"], "deny");
        assert!(ask.answer(&answers(&[("7", &["A"])]), "default").is_err());
        assert!(ask.answer(&ONCE, "default").is_err());
    }

    fn form(schema: Value) -> Value {
        json!({ "subtype": "elicitation", "mcp_server_name": "db", "message": "Sure?",
                "mode": "form", "requested_schema": schema })
    }

    #[test]
    fn turns_a_form_into_questions_and_typed_values() {
        let mut request = form(json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "title": "Name", "description": "Yours" },
                "age": { "type": "integer" },
                "color": { "type": "string", "oneOf": [{ "const": "r", "title": "Red" }] },
                "ok": { "type": "boolean" },
                "tags": { "type": "array", "items": { "type": "string", "enum": ["a", "b"] } },
            },
            "required": ["name"],
        }));
        request["property_order"] = json!(["name", "age", "color", "ok", "tags"]);
        let ask = pending(request);
        let AskKind::Questions { questions, .. } = &ask.ask.kind else { panic!() };
        let shown: Vec<_> = questions.iter().map(|question| question.text.as_str()).collect();
        assert_eq!(shown, ["Name: Yours", "age", "color", "ok", "tags"]);
        let full = [
            ("name", &["Bo"][..]),
            ("age", &["7"]),
            ("color", &["Red"]),
            ("ok", &["No"]),
            ("tags", &["a", "b"]),
        ];
        assert_eq!(
            reply(&ask, &answers(&full)),
            json!({ "action": "accept", "content":
                { "name": "Bo", "age": 7, "color": "r", "ok": false, "tags": ["a", "b"] } })
        );
        assert_eq!(
            reply(&ask, &answers(&[("name", &["Bo"]), ("age", &[" "])])),
            json!({ "action": "accept", "content": { "name": "Bo" } })
        );
        for wrong in [
            &[("age", &["7"][..])][..],
            &[("name", &["Bo"]), ("age", &["old"])],
            &[("name", &["Bo"]), ("color", &["Blue"])],
        ] {
            assert!(ask.answer(&answers(wrong), "default").is_err(), "{wrong:?}");
        }
    }

    #[test]
    fn an_empty_form_asks_for_a_yes_and_an_unknown_one_can_only_be_declined() {
        let empty = pending(form(json!({ "type": "object", "properties": {} })));
        assert!(matches!(&empty.ask.kind, AskKind::Confirm { title, source, .. }
            if title == "Sure?" && source == "db"));
        assert_eq!(reply(&empty, &ONCE)["action"], "accept");
        assert_eq!(reply(&empty, &Decision::Decline)["action"], "decline");

        let nested = json!({ "type": "object", "properties": { "a": { "type": "object" } } });
        let across = json!({ "type": "object", "properties": {}, "minProperties": 1 });
        for schema in [nested, across, json!({ "type": "object" })] {
            let ask = pending(form(schema.clone()));
            assert!(matches!(ask.ask.kind, AskKind::Unsupported { .. }), "{schema}");
            assert!(ask.answer(&ONCE, "default").is_err());
            assert_eq!(reply(&ask, &Decision::Decline)["action"], "decline");
        }
    }

    #[test]
    fn opens_only_web_pages() {
        let page = |url: &str| {
            pending(json!({ "subtype": "elicitation", "mcp_server_name": "db", "mode": "url",
                            "message": "Sign in", "url": url }))
            .ask
            .kind
        };
        assert!(matches!(page("https://example.com"), AskKind::Link { .. }));
        assert!(matches!(page("file:///etc/passwd"), AskKind::Unsupported { .. }));
    }

    #[test]
    fn approving_a_plan_returns_to_the_chosen_mode() {
        let ask = pending(json!({ "subtype": "can_use_tool", "tool_name": "ExitPlanMode",
                                  "tool_use_id": "t", "input": { "plan": "# Do it" } }));
        assert_eq!(ask.ask.kind, AskKind::Plan { text: "# Do it".into() });
        let approved = reply(&ask, &ONCE);
        assert_eq!(approved["updatedPermissions"][0]["mode"], "acceptEdits");
        let reply = reply(&ask, &Decision::Deny { reason: Some("smaller".into()) });
        assert_eq!(reply, json!({ "behavior": "deny", "message": "smaller" }));
    }
}
