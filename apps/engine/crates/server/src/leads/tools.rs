use super::{Leads, Request};
use base::{Error, Result, SessionId};
use harness::Later;
use mcp::{Answer, Effect, Info, ToolSet};
use serde_json::{Map, Value, json};

const TOOLS: &[(&str, &str, &str)] = &[
    (
        "lead_plan",
        "plan",
        "Set where the goal stands, the next observable milestone and 1–8 measurable acceptance criteria. The person reads summary and next side by side: one short plain sentence each, without repeating one in the other. Keep criteria under 60 characters. Reconcile a moved clean lead tip.",
    ),
    (
        "lead_task",
        "add",
        "Create a planned task in an isolated checkout. No dispatch yet. Name it by its outcome in 2–5 words, group by part of the product. Specify relative file or directory boundaries and actual prerequisite IDs. A verifier gets an exact detached snapshot.",
    ),
    (
        "lead_dispatch",
        "dispatch",
        "Dispatch a ready child or steer its owner, using the configured role and available capacity. Delivery is receipted and the final reply wakes this lead.",
    ),
    (
        "lead_hold",
        "hold",
        "Stop a linked worker, preserving edits and queue. Explain why and inspect before dispatching again.",
    ),
    (
        "lead_integrate",
        "integrate",
        "Combine the exact returned builder tip into this lead's clean private candidate. Never pushes or merges to main. Follow with independent verification.",
    ),
    (
        "lead_result",
        "result",
        "Attach an existing artefact from this lead session to the independently checked candidate. Use its saved id and exact version (the returned revision). Never substitute a later file.",
    ),
    (
        "lead_question",
        "question",
        "Ask one preference, never a permission. Each option title is what its button says: a short action under 40 characters. Compare like measures in order with values under 40 characters, cite observations, name risks, cost of delay and unaffected work in one short sentence each. recommend is zero based. better names the option that wins each measure, -1 for a tie. impacts replace the named briefs only on human selection.",
    ),
    (
        "worker_report",
        "report",
        "Report against your ticket. For ready, builders provide exact files to commit locally. Verifiers use checked and provide evidence on the pinned candidate, one observation per criterion in order. Return after a final report.",
    ),
];

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

fn schema(action: &str) -> Value {
    let s = json!({"type":"string"});
    let n = json!({"type":"integer"});
    let b = json!({"type":"boolean"});
    let array = |items: &Value| json!({"type":"array","items":items});
    let impact = object(json!({"task":n,"brief":s}), &["task", "brief"]);
    let option = object(
        json!({"title":s,"values":array(&s),"risk":s,"impacts":array(&impact)}),
        &["title", "values", "risk", "impacts"],
    );
    let finding = object(
        json!({"criterion":s,"verdict":{"type":"string","enum":["passed","failed","untested"]},"observation":s}),
        &["criterion", "verdict", "observation"],
    );
    let mut fields = match action {
        "plan" => json!({"summary":s,"next":s,"criteria":array(&s)}),
        "add" => {
            json!({"name":s,"group":s,"brief":s,"scope":array(&s),"after":array(&n),"role":{"type":"string","enum":["builder","investigator","verifier"]}})
        }
        "dispatch" => json!({"child":n,"instruction":s}),
        "hold" => json!({"child":n,"reason":s}),
        "integrate" => json!({"child":n,"tip":s,"candidate":s}),
        "result" => json!({"candidate":s,"id":s,"version":n}),
        "question" => {
            json!({"choice":object(json!({"title":s,"reason":s,"evidence":s,"measures":array(&s),"options":array(&option),"better":array(&n),"recommend":n,"waiting":s,"continues":s,"urgent":b,"delegable":b}),&["title","reason","evidence","measures","options","recommend","waiting","continues","urgent","delegable"])})
        }
        _ => {
            json!({"ticket":s,"status":{"type":"string","enum":["progress","blocked","ready","checked"]},"note":s,"files":array(&s),
            "evidence":object(json!({"candidate":s,"checks":array(&finding),"gaps":s,"risk":s,"undo":s}),&["candidate","checks","gaps","risk","undo"])})
        }
    };
    fields["revision"] = n;
    fields["requestId"] = s;
    let required = fields
        .as_object()
        .into_iter()
        .flat_map(|m| m.keys())
        .map(String::as_str)
        .filter(|k| !matches!(*k, "evidence" | "files"))
        .collect::<Vec<_>>();
    object(fields.clone(), &required)
}

impl ToolSet for Leads {
    fn list(&self) -> Vec<Info> {
        let mut tools = vec![Info {
            name: "lead_brief",
            effect: Effect::Reads,
            about: "Read this goal’s current plan revision, limits, tasks, direction and exact evidence. Available only to assigned sessions.",
            schema: object(json!({}), &[]),
        }];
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
                return Ok(self.detail(task).await?.into());
            }
            let (_, action, _) = TOOLS
                .iter()
                .find(|t| t.0 == name)
                .ok_or_else(|| Error::invalid("Unknown goal tool."))?;
            let revision = args.remove("revision");
            let id = args.remove("requestId");
            args.insert("action".into(), json!(action));
            let request: Request = serde_json::from_value(
                json!({"task":task,"requestId":id,"revision":revision,"command":args}),
            )
            .map_err(|e| Error::invalid(format!("Check the tool arguments: {e}")))?;
            Ok(self.run(Some(caller), request).await?.into())
        })
    }
}
