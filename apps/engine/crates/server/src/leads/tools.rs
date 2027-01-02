use super::{Leads, Request, repos::Search};
use base::{Error, Result, SessionId, digest_hex};
use harness::Later;
use mcp::{Answer, Effect, Info, ToolSet};
use serde_json::{Map, Value, json};

const TOOLS: &[(&str, &str, &str)] = &[
    (
        "lead_plan",
        "plan",
        "Set 1–8 distinct, testable outcomes of 3–4 words (40 characters). Summary and next differ, up to 8 words (60). title names the goal (40). Use the latest revision, first 1. Reconcile a moved clean lead tip.",
    ),
    (
        "lead_task",
        "add",
        "Create a task in an isolated checkout, then dispatch separately. Name the outcome (40 characters), group by area (32). scope has paths you have seen, or . for all. after has child ids only. repo is an id or absolute folder, which joins the goal. A verifier gets a pinned snapshot of all repositories the goal changed. Use replaces for a failed verifier. harness, model and effort choose the agent, why says it (60).",
    ),
    (
        "lead_dispatch",
        "dispatch",
        "Dispatch a ready child or steer its owner. The brief goes along: add only news. scope adds paths. After a failed check, dispatch the original builder for corrections, with a stronger model or effort if needed. The final reply wakes this lead.",
    ),
    (
        "lead_hold",
        "hold",
        "Stop a linked worker, preserving edits and queue. Explain why and inspect before dispatching again.",
    ),
    (
        "lead_integrate",
        "integrate",
        "Combine the exact returned builder tip into the lead's clean private branch of that repository, from its current candidate. Never pushes or merges to main. Follow with independent verification.",
    ),
    (
        "lead_commit",
        "commit",
        "Commit a small change you made yourself in your own checkout: your folder, or with repo the one lead_task answered as yourCheckout. Name every file you changed and the candidate you started from. Without a plan the first line of message becomes it. Follow with independent verification.",
    ),
    (
        "lead_result",
        "result",
        "Attach an existing artefact from this lead session to the independently checked home candidate. Use its saved id and exact version (the returned revision). Never substitute a later file.",
    ),
    (
        "lead_question",
        "question",
        "Ask one preference, never a permission. Each option title is what its button says: a short action under 40 characters. Compare like measures in order with values under 40 characters, cite observations, name risks, cost of delay and unaffected work in one short sentence each. recommend is zero based. better names the option that wins each measure, -1 for a tie. impacts replace the named briefs only on human selection.",
    ),
    (
        "worker_report",
        "report",
        "Report against your ticket. No revision needed. Builders submit exact files for ready. Verifiers submit checked with the pinned candidate, one observation (120 characters) per criterion in order. Optional proof uses saved screenshots, a measurement or count. Return after a final report.",
    ),
];

/// Whether something else than the revision of the plan says what an action is about.
fn is_ordered(action: &str) -> bool {
    matches!(action, "report" | "add" | "dispatch" | "hold" | "commit")
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

fn schema(action: &str) -> Value {
    let s = json!({"type":"string"});
    let n = json!({"type":"integer"});
    let b = json!({"type":"boolean"});
    let short = |n: u32| json!({"type":"string","minLength":1,"maxLength":n});
    let array = |items: &Value| json!({"type":"array","items":items});
    let impact = object(json!({"task":n,"brief":s}), &["task", "brief"]);
    let option = object(
        json!({"title":short(40),"values":array(&short(40)),"risk":short(100),"impacts":array(&impact)}),
        &["title", "values", "risk", "impacts"],
    );
    let shot = object(json!({"id":s,"version":n,"label":short(32)}), &["id", "version", "label"]);
    let proof = json!({"anyOf":[
        object(json!({"kind":{"type":"string","enum":["shots"]},"shots":{"type":"array","items":shot,"minItems":1,"maxItems":4}}),&["kind","shots"]),
        object(json!({"kind":{"type":"string","enum":["change"]},"unit":short(20),"before":{"type":"number"},"after":{"type":"number"}}),&["kind","unit","before","after"]),
        object(json!({"kind":{"type":"string","enum":["count"]},"unit":short(20),"value":n,"items":{"type":"array","maxItems":48,"items":short(32)}}),&["kind","unit","value"])
    ]});
    let open = object(
        json!({"kind":{"type":"string","enum":["risk","untested"]},"text":short(50)}),
        &["kind", "text"],
    );
    let ran = json!({"type":"string","maxLength":120,
        "description":"The test, command or page you ran for it. Empty if you only read, which is untested."});
    let finding = object(
        json!({"criterion":s,"verdict":{"type":"string","enum":["passed","failed","untested"]},"ran":ran,"observation":short(120),"proof":proof}),
        &["criterion", "verdict", "ran", "observation"],
    );
    let repo = json!({"anyOf":[n,s]});
    let mut fields = match action {
        "plan" => {
            json!({"summary":short(60),"next":short(60),"criteria":{"type":"array","minItems":1,"maxItems":8,"items":short(40)},"title":short(40)})
        }
        "add" => {
            json!({"name":short(40),"group":short(32),"brief":s,"scope":array(&s),"after":array(&n),"replaces":n,"role":{"type":"string","enum":["builder","investigator","verifier"]},
            "repo":repo,"harness":s,"model":s,"effort":s,"why":short(60)})
        }
        "dispatch" => {
            json!({"child":n,"instruction":s,"scope":array(&s),"model":s,"effort":s})
        }
        "commit" => json!({"files":array(&s),"message":s,"repo":repo,"candidate":s}),
        "hold" => json!({"child":n,"reason":s}),
        "integrate" => json!({"child":n,"tip":s,"candidate":s}),
        "result" => json!({"candidate":s,"id":s,"version":n}),
        "question" => {
            json!({"choice":object(json!({"title":short(80),"reason":short(180),"evidence":s,"measures":array(&short(32)),"options":array(&option),"better":array(&n),"recommend":n,"waiting":short(100),"continues":short(100),"urgent":b,"delegable":b}),&["title","reason","evidence","measures","options","recommend","waiting","continues","urgent","delegable"])})
        }
        _ => {
            json!({"ticket":s,"status":{"type":"string","enum":["progress","blocked","ready","checked"]},"note":s,"files":array(&s),
            "evidence":object(json!({"candidate":s,"checks":array(&finding),"headline":short(60),"open":{"type":"array","items":open,"maxItems":6}}),&["candidate","checks"])})
        }
    };
    if action != "report" {
        fields["revision"] = n;
    }
    fields["requestId"] = s;
    let required = fields
        .as_object()
        .into_iter()
        .flat_map(|m| m.keys())
        .map(String::as_str)
        .filter(|k| {
            !matches!(*k, "evidence" | "replaces" | "repo" | "harness" | "model" | "effort" | "why")
                && (!matches!(*k, "title" | "scope") || action == "add")
                && (*k != "files" || action == "commit")
                && (*k != "revision" || !is_ordered(action))
        })
        .collect::<Vec<_>>();
    object(fields.clone(), &required)
}

/// Some verifiers put what belongs into `evidence` beside it. What they mean is clear.
fn gather_evidence(args: &mut Map<String, Value>) {
    for key in ["candidate", "checks", "headline", "open"] {
        if let Some(value) = args.remove(key)
            && let Some(evidence) =
                args.entry("evidence").or_insert_with(|| json!({})).as_object_mut()
        {
            evidence.entry(key).or_insert(value);
        }
    }
}

impl ToolSet for Leads {
    fn list(&self) -> Vec<Info> {
        let mut tools = vec![
            Info {
                name: "lead_brief",
                effect: Effect::Reads,
                about: "Recover after stale-plan or lost context only. Assignments, receipts and updates already include what to do next. Repeated reads return unchanged. Use full only for lost context.",
                schema: object(json!({"full":{"type":"boolean"}}), &[]),
            },
            Info {
                name: "lead_repos",
                effect: Effect::Reads,
                about: "Repositories this goal can use, those of its project first. query is part of a name, folder or project. Pass next as after for more. Give lead_task the id, or the path if there is none.",
                schema: object(json!({"query":{"type":"string"},"after":{"type":"integer"}}), &[]),
            },
        ];
        tools.extend(TOOLS.iter().map(|(name, action, about)| Info {
            name,
            about,
            effect: Effect::Acts,
            schema: schema(action),
        }));
        tools
    }
    fn call<'a>(
        &'a self,
        caller: SessionId,
        name: &'a str,
        mut args: Map<String, Value>,
    ) -> Later<'a, Result<Answer>> {
        Box::pin(async move {
            let task = self.membership(caller).await?;
            if name == "lead_brief" {
                let goal = self.read(task).await?;
                return Ok(self
                    .coordination
                    .brief(&goal, caller, args.get("full") == Some(&Value::Bool(true)))
                    .into());
            }
            if name == "lead_repos" {
                let goal = self.read(task).await?;
                if goal.session != caller {
                    return Err(Error::forbidden("This action requires a different owner."));
                }
                let search: Search = serde_json::from_value(Value::Object(args))
                    .map_err(|e| Error::invalid(format!("Check the tool arguments: {e}")))?;
                return self.repos(&goal, search).await.map(Answer::from);
            }
            let (_, action, _) = TOOLS
                .iter()
                .find(|t| t.0 == name)
                .ok_or_else(|| Error::invalid("Unknown goal tool."))?;
            let revision = args.remove("revision").or_else(|| is_ordered(action).then(|| json!(0)));
            if *action == "report" {
                gather_evidence(&mut args);
            }
            let id = args.remove("requestId").filter(|id| !id.is_null());
            args.insert("action".into(), json!(action));
            // Without an id the call is its own: the same one again is a repeat, not a second one.
            let id = id.unwrap_or_else(|| {
                json!(digest_hex([json!([revision, args]).to_string().as_bytes()]))
            });
            let request: Request = serde_json::from_value(
                json!({"task":task,"requestId":id,"revision":revision,"command":args}),
            )
            .map_err(|e| Error::invalid(format!("Check the tool arguments: {e}")))?;
            match self.run(Some(caller), request).await {
                Err(error) if error.has_code("stale-plan") => Err(Error::conflict(
                    "The plan changed. Use lead_brief once to recover, then use receipt revisions.",
                )
                .code("stale-plan")),
                // The engine says it to a person as well, who has no such tool.
                Err(error) if error.has_code("dirty-candidate") && name != "lead_commit" => {
                    let said =
                        format!("{} Deliver your own edits with lead_commit.", error.message());
                    Err(Error::conflict(said).code("dirty-candidate"))
                }
                result => result.map(Answer::from),
            }
        })
    }
}
