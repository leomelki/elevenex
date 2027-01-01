use super::{Leads, Request, repos::Search};
use base::{Error, Result, SessionId};
use harness::Later;
use mcp::{Answer, Effect, Info, ToolSet};
use serde_json::{Map, Value, json};

const TOOLS: &[(&str, &str, &str)] = &[
    (
        "lead_plan",
        "plan",
        "Set 1–8 distinct, testable outcomes (40 characters each). Summary and next are short, different lines (60 each). Use the latest receipt revision. Reconcile a moved clean lead tip.",
    ),
    (
        "lead_task",
        "add",
        "Create a task in an isolated checkout, then dispatch separately. Name the outcome (40 characters), group by area (32). Give relative path boundaries and prerequisite IDs. repo is an id or absolute folder of another repository, which joins the goal. A verifier gets a pinned snapshot of its repository and the others the goal changed. Use replaces for a failed verifier task. harness, model and effort choose the agent, why says it in a few words (60).",
    ),
    (
        "lead_dispatch",
        "dispatch",
        "Dispatch a ready child or steer its owner. After a failed check, dispatch the original builder for corrections, with a stronger model or effort if needed. Its workspace is restored automatically. The final reply wakes this lead.",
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
        "Commit a small change you made yourself in your own checkout: your folder, or with repo the one lead_task answered as checkout. Name every file you changed and the candidate you started from. The engine commits exactly those and moves the candidate. Follow with independent verification.",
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
    let finding = object(
        json!({"criterion":s,"verdict":{"type":"string","enum":["passed","failed","untested"]},"observation":short(120),"proof":proof}),
        &["criterion", "verdict", "observation"],
    );
    let repo = json!({"anyOf":[n,s]});
    let mut fields = match action {
        "plan" => {
            json!({"summary":short(60),"next":short(60),"criteria":{"type":"array","minItems":1,"maxItems":8,"items":short(40)}})
        }
        "add" => {
            json!({"name":short(40),"group":short(32),"brief":s,"scope":array(&s),"after":array(&n),"replaces":n,"role":{"type":"string","enum":["builder","investigator","verifier"]},
            "repo":repo,"harness":s,"model":s,"effort":s,"why":short(60)})
        }
        "dispatch" => json!({"child":n,"instruction":s,"model":s,"effort":s}),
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
                && (*k != "files" || action == "commit")
                && (*k != "revision" || !is_ordered(action))
        })
        .collect::<Vec<_>>();
    object(fields.clone(), &required)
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
            let id = args.remove("requestId");
            args.insert("action".into(), json!(action));
            let request: Request = serde_json::from_value(
                json!({"task":task,"requestId":id,"revision":revision,"command":args}),
            )
            .map_err(|e| Error::invalid(format!("Check the tool arguments: {e}")))?;
            match self.run(Some(caller), request).await {
                Err(error) if error.has_code("stale-plan") => Err(Error::conflict(
                    "The plan changed. Use lead_brief once to recover, then use receipt revisions.",
                )
                .code("stale-plan")),
                result => result.map(Answer::from),
            }
        })
    }
}
