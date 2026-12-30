//! Questions from Pi's extensions, ours included.

use base::{Error, Result};
use harness::{Answer, AskKind, Choice, Decision, Question};
use serde_json::{Value, json};

/// Marks a request made by our own extension, whose placeholder is a form.
const OURS: &str = "elevenex:questions";

/// How the answer has to be phrased.
#[derive(Clone, Debug, PartialEq)]
pub enum Reply {
    /// Our extension passes the text to the agent.
    Form(Vec<Question>),
    /// One value, either a choice or free text.
    Value,
    Confirm,
}

pub struct Asked {
    pub kind: AskKind,
    pub reply: Reply,
    /// Pi's id of the tool call that asks.
    pub call: Option<String>,
}

/// `None` for requests that expect no answer.
pub fn read(request: &Value) -> Option<Asked> {
    let text = |key: &str| request[key].as_str().unwrap_or_default().to_owned();
    let single = |choices, message| {
        let questions =
            vec![Question { id: "0".into(), text: text("title"), multiple: false, choices }];
        let kind = AskKind::Questions { message, questions, blocking: true };
        Some(Asked { kind, reply: Reply::Value, call: None })
    };
    match request["method"].as_str()? {
        "input" if request["title"] == OURS => {
            let form: Value = serde_json::from_str(&text("placeholder")).ok()?;
            let questions: Vec<_> =
                form["questions"].as_array()?.iter().enumerate().map(question).collect();
            Some(Asked {
                kind: AskKind::Questions {
                    message: String::new(),
                    questions: questions.clone(),
                    blocking: true,
                },
                reply: Reply::Form(questions),
                call: form["callId"].as_str().map(str::to_owned),
            })
        }
        "select" => {
            let options = request["options"].as_array()?.iter().filter_map(Value::as_str);
            single(options.map(|label| choice(label, "")).collect(), String::new())
        }
        "input" => single(vec![], text("placeholder")),
        "editor" => single(vec![], text("prefill")),
        "confirm" => Some(Asked {
            kind: AskKind::Confirm {
                title: text("title"),
                source: "Pi extension".into(),
                description: text("message"),
            },
            reply: Reply::Confirm,
            call: None,
        }),
        _ => None,
    }
}

fn choice(label: &str, detail: &str) -> Choice {
    Choice { label: label.to_owned(), detail: detail.to_owned() }
}

fn question((index, question): (usize, &Value)) -> Question {
    let options = question["options"].as_array().into_iter().flatten();
    let option = |option: &Value| {
        let detail = option["description"].as_str().unwrap_or_default();
        Some(choice(option["label"].as_str()?, detail))
    };
    Question {
        id: index.to_string(),
        text: question["question"].as_str().unwrap_or_default().to_owned(),
        multiple: question["multiSelect"] == true,
        choices: options.filter_map(option).collect(),
    }
}

/// The message that answers request `id`.
pub fn answer(id: &str, reply: &Reply, decision: Decision) -> Result<Value> {
    let with = |key: &str, value: Value| {
        let mut message = json!({ "type": "extension_ui_response", "id": id });
        message[key] = value;
        message
    };
    let wrong = || Error::invalid("That is not an answer to this question.").code("wrong-answer");
    Ok(match (reply, decision) {
        (Reply::Confirm, Decision::Approve { .. }) => with("confirmed", true.into()),
        (Reply::Confirm, Decision::Deny { .. }) => with("confirmed", false.into()),
        (_, Decision::Decline | Decision::Deny { .. }) => cancelled(id),
        (Reply::Value, Decision::Answers(answers)) => {
            let value =
                answers.into_iter().next().and_then(|answer| answer.values.into_iter().next());
            with("value", value.ok_or_else(wrong)?.into())
        }
        (Reply::Form(questions), Decision::Answers(answers)) => {
            with("value", told(questions, &answers).ok_or_else(wrong)?.into())
        }
        _ => return Err(wrong()),
    })
}

pub fn cancelled(id: &str) -> Value {
    json!({ "type": "extension_ui_response", "id": id, "cancelled": true })
}

/// What the agent reads. Questions left open are named as such.
fn told(questions: &[Question], answers: &[Answer]) -> Option<String> {
    if !answers.iter().all(|answer| questions.iter().any(|q| q.id == answer.question)) {
        return None;
    }
    let line = |question: &Question| {
        let values = answers.iter().find(|answer| answer.question == question.id);
        let values = values.map(|answer| answer.values.join(", ")).unwrap_or_default();
        let values = if values.is_empty() { "(no answer)" } else { &values };
        format!("{}\n{values}", question.text)
    };
    Some(questions.iter().map(line).collect::<Vec<_>>().join("\n\n"))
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
    fn our_form_becomes_questions_and_the_answers_become_text() {
        let form = json!({ "callId": "c1", "questions": [
            { "question": "Which?", "options": [{ "label": "A", "description": "first" }] },
            { "question": "Sizes?", "multiSelect": true, "options": [{ "label": "S" }] },
        ]});
        let request = json!({ "method": "input", "title": OURS, "placeholder": form.to_string() });
        let asked = read(&request).unwrap();
        assert_eq!(asked.call.as_deref(), Some("c1"));
        let AskKind::Questions { questions, .. } = asked.kind else { panic!("not questions") };
        assert_eq!((questions[0].multiple, questions[1].multiple), (false, true));
        assert_eq!(questions[0].choices[0].detail, "first");
        let reply = answer("9", &asked.reply, answers(&[("1", &["S", "XL"])])).unwrap();
        assert_eq!(reply["value"], "Which?\n(no answer)\n\nSizes?\nS, XL");
        assert!(answer("9", &asked.reply, answers(&[("7", &["S"])])).is_err());
        assert_eq!(answer("9", &asked.reply, Decision::Decline).unwrap()["cancelled"], true);
    }

    #[test]
    fn other_extensions_get_the_reply_their_dialog_expects() {
        let confirm = read(&json!({ "method": "confirm", "title": "Sure?" })).unwrap().reply;
        let approve = Decision::Approve { always: false };
        assert_eq!(answer("1", &confirm, approve.clone()).unwrap()["confirmed"], true);
        let deny = Decision::Deny { reason: None };
        assert_eq!(answer("1", &confirm, deny).unwrap()["confirmed"], false);
        let select = read(&json!({ "method": "select", "options": ["x", "y"] })).unwrap().reply;
        assert_eq!(answer("1", &select, answers(&[("0", &["y"])])).unwrap()["value"], "y");
        assert!(answer("1", &select, approve).unwrap_err().has_code("wrong-answer"));
        assert!(read(&json!({ "method": "setWidget" })).is_none());
    }
}
