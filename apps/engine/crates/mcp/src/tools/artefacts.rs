//! Documents saved for the person.

use super::{Me, REQUEST, check_request};
use crate::{
    args::{Arg, args, words, wrong},
    tool::{Answer, Effect, Picture, Tool},
};
use base::{Result, TaskId};
use base64::{Engine, prelude::BASE64_STANDARD};
use files::{Address, Artefact, Chart, Draft, Excerpt, Format, Part, Root, Source};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use session::Row;

pub fn tools() -> Vec<Tool> {
    vec![
        Tool::new(
            "save_task_artefact",
            Effect::Notes,
            "Save a document for the user in your task: a report, chart, diagram, picture or interactive page. Pass exactly one of body, content, chart and path. It is a snapshot; saving the same id again with expectedRevision makes a new revision. Put the returned link on a line of its own in your reply.",
            save,
        ),
        Tool::new(
            "artefact_format_guide",
            Effect::Reads,
            "A working example of a document of this kind, and the folder for drafts.",
            guide,
        ),
        Tool::new(
            "write_artefact_file",
            Effect::Notes,
            "Write a file into the task's folder for drafts, outside Git, when your own tools cannot write there. Save it with source managed.",
            write,
        ),
        Tool::new(
            "list_artefacts",
            Effect::Reads,
            "Saved documents of a task, or all revisions of one.",
            list,
        ),
        Tool::new(
            "read_artefact",
            Effect::Reads,
            "Read a saved document, by the link a user gave you or by id.",
            read,
        ),
    ]
}

/// Managed agents may offer a local, immutable preview to the user. No
/// draft-folder writes, cross-task address resolution, or viewer control.
pub(super) fn preview() -> Tool {
    Tool::new(
        "save_task_artefact",
        Effect::Notes,
        "Save a local preview in your own task. Supply one of body, content, chart or a checkout-relative path. Include the returned Markdown link on its own line in present.output. For a revision, use expectedRevision. Nothing is published externally.",
        |me, args: Save| async move {
            if matches!(args.source, Some(From::Managed)) {
                return Err(super::inbox::denied());
            }
            save(me, args).await
        },
    )
}

words!(Kind {
    Html = "html",
    Markdown = "markdown",
    Text = "text",
    Image = "image",
    Chart = "chart",
});
words!(From { Checkout = "checkout", Managed = "managed" });

fn parsed<T: DeserializeOwned>(value: Value, wanted: &str) -> Result<T, String> {
    serde_json::from_value(value).map_err(|_| wanted.to_owned())
}

struct ChartData(Chart);
impl Arg for ChartData {
    fn schema() -> Value {
        let text = json!({ "type": "string" });
        json!({
            "type": "object",
            "properties": {
                "type": { "type": "string", "enum": ["bar", "line"] },
                "unit": text,
                "labels": { "type": "array", "items": text },
                "series": { "type": "array", "items": {
                    "type": "object",
                    "properties": {
                        "label": text, "values": { "type": "array", "items": { "type": "number" } },
                    },
                    "required": ["label", "values"],
                } },
            },
            "required": ["type", "labels", "series"],
        })
    }
    fn read(value: Value) -> Result<Self, String> {
        let wanted = "{type: bar or line, unit, labels, series: [{label, values}]}, each series with one value per label";
        let chart: Chart = parsed(value, wanted)?;
        if chart.is_valid() { Ok(Self(chart)) } else { Err(wanted.into()) }
    }
}
impl Clone for ChartData {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}
impl std::fmt::Debug for ChartData {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Debug)]
struct Section(Part);
impl Arg for Section {
    fn schema() -> Value {
        let text = json!({ "type": "string" });
        json!({ "type": "object", "properties": { "id": text, "label": text },
                "required": ["id", "label"] })
    }
    fn read(value: Value) -> Result<Self, String> {
        parsed(value, "{id, label}").map(Self)
    }
}

args! { Save {
    id: String = "A lowercase word such as latency-report. The same for every revision.",
    title: String = "",
    format: Kind = "",
    body: Option<String> = "The inside of an HTML page. It gets a readable style.",
    content: Option<String> = "The whole document. Base64 for an image.",
    chart: Option<ChartData> = "",
    path: Option<String> = "A file instead, relative to source.",
    source: Option<From> = "checkout: your task's checkout. managed: the folder for drafts, see artefact_format_guide. checkout if omitted.",
    files: Option<Vec<String>> = "Other files that the HTML page at path uses.",
    bundle_root: Option<String> = "Folder in source that path and files are relative to.",
    parts: Option<Vec<Section>> = "Elements of an HTML page, by id, that the user can refer to.",
    folder: Option<Vec<String>> = "Folder to list it in, outermost first.",
    version_label: Option<String> = "",
    expected_revision: Option<crate::args::Within<1, 1_000_000>> = "The revision this replaces. Leave out for a new document.",
    check_only: bool = "Save nothing, only say what would not work.",
    request_id: Option<String> = REQUEST,
} }

/// Where `source: checkout` points.
async fn checkout(me: &Me, row: &Row) -> Result<Root> {
    Root::open(me.engine.work.checkout(row.task).await?.path).await
}

async fn save(me: Me, args: Save) -> Result<Value> {
    if let Some(id) = &args.request_id {
        check_request(id)?;
    }
    let draft = Draft {
        id: args.id,
        title: args.title,
        folder: args.folder.unwrap_or_default(),
        entry: false,
        format: match args.format {
            Kind::Html => Format::Html,
            Kind::Markdown => Format::Markdown,
            Kind::Text => Format::Text,
            Kind::Image => Format::Image,
            Kind::Chart => Format::Chart,
        },
        body: args.body,
        content: args.content,
        chart: args.chart.map(|chart| chart.0),
        path: args.path,
        source: match args.source {
            None | Some(From::Checkout) => Source::Checkout,
            Some(From::Managed) => Source::Managed,
        },
        bundle_root: args.bundle_root,
        files: args.files,
        parts: args.parts.unwrap_or_default().into_iter().map(|part| part.0).collect(),
        version_label: args.version_label,
        expected_revision: args.expected_revision.and_then(|revision| revision.0.try_into().ok()),
        request_id: args.request_id,
    };
    let row = me.row().await?;
    let root = checkout(&me, &row).await?;
    let artefacts = me.engine.artefacts.clone();
    if args.check_only {
        let check = artefacts.check(row.task, me.id, &root, &draft).await?;
        return Ok(json!(check));
    }
    let id = me.id;
    let saved =
        me.carry_out(async move { artefacts.save(row.task, id, &root, draft).await }).await?;
    Ok(json!({
        "id": saved.id,
        "revision": saved.revision,
        "link": saved.address().markdown(&saved.title),
        "parts": Some(&saved.parts).filter(|parts| !parts.is_empty()),
    }))
}

words!(Example {
    Decision = "decision",
    Benchmark = "benchmark",
    Walkthrough = "walkthrough",
    Diagram = "diagram",
    Interactive = "interactive",
});

args! { Guide { example: Example = "", } }

async fn guide(me: Me, args: Guide) -> Result<Value> {
    let folder = me.engine.artefacts.drafts(me.row().await?.task).await?.path();
    let (advice, example) = match args.example {
        Example::Decision => (
            "Say what you recommend and what would change your mind. Markdown headings become parts.",
            json!({ "id": "rollout-choice", "title": "Rollout choice", "format": "markdown",
                "content": "## Recommendation\nStart with one worker pool.\n\n## Revisit when\nThe first pool meets its latency target." }),
        ),
        Example::Benchmark => (
            "A chart comes with point references and a table. Name the unit and use measured values.",
            json!({ "id": "queue-latency", "title": "Queue latency", "format": "chart", "chart": {
                "type": "line", "unit": "ms", "labels": ["1 worker", "8 workers"],
                "series": [{ "label": "Before", "values": [12, 49] }, { "label": "After", "values": [12, 21] }] } }),
        ),
        Example::Walkthrough => (
            "Keep findings beside their evidence. Headings, quotes, code, figures, details and tables are styled.",
            json!({ "id": "cache-review", "title": "Cache review", "format": "html",
                "parts": [{ "id": "stale", "label": "Stale replies" }],
                "body": "<main><h1>Cache review</h1><section id=\"stale\"><h2>Stale replies</h2><p>A late reply belongs to the old revision.</p><pre><code>reply.revision === current.revision</code></pre></section></main>" }),
        ),
        Example::Diagram => (
            "Inline SVG with a viewBox scales with the panel. Use currentColor, and describe it in text.",
            json!({ "id": "snapshot-flow", "title": "Snapshot flow", "format": "html",
                "body": "<main><figure><svg viewBox=\"0 0 320 80\" role=\"img\" aria-label=\"A draft becomes a snapshot\"><g fill=\"none\" stroke=\"currentColor\"><rect x=\"2\" y=\"12\" width=\"100\" height=\"52\" rx=\"8\"/><path d=\"M108 38h92m-7-6 7 6-7 6\"/><rect x=\"208\" y=\"12\" width=\"110\" height=\"52\" rx=\"8\"/></g><g fill=\"currentColor\" text-anchor=\"middle\"><text x=\"52\" y=\"43\">Draft</text><text x=\"263\" y=\"43\">Snapshot</text></g></svg><figcaption>Saving copies the draft.</figcaption></figure></main>" }),
        ),
        Example::Interactive => (
            "A labelled control and a small script are often enough. Nothing can be loaded from the network.",
            json!({ "id": "batch-estimate", "title": "Batch estimate", "format": "html",
                "body": "<main><label for=\"n\">Workers</label> <input id=\"n\" type=\"range\" min=\"1\" max=\"8\" value=\"4\"> <output class=\"result\" id=\"out\">30 minutes</output></main><script>n.oninput = () => { out.textContent = Math.ceil(120 / n.value) + ' minutes' }</script>" }),
        ),
    };
    Ok(json!({
        "advice": advice,
        "arguments": example,
        "limits": "Text 512 KB, picture 2 MB, page with files 3 MB and 64 files.",
        "draftsFolder": folder,
    }))
}

args! { WriteFile {
    path: String = "Relative, such as report/index.html.",
    content: String = "",
    base64: bool = "content is Base64 and not text.",
    replaces: Option<String> = "To replace a file: the digest returned when it was written.",
} }

async fn write(me: Me, args: WriteFile) -> Result<Value> {
    let bytes = if args.base64 {
        BASE64_STANDARD
            .decode(args.content.trim())
            .map_err(|_| wrong("`content` is not Base64.".into()))?
    } else {
        args.content.into_bytes()
    };
    let replaces = args.replaces.map(|digest| {
        serde_json::from_value(digest.into())
            .map_err(|_| wrong("`replaces` must be a digest that this tool returned.".into()))
    });
    let (replaces, task, id) = (replaces.transpose()?, me.row().await?.task, me.id);
    let artefacts = me.engine.artefacts.clone();
    let write =
        async move { artefacts.write_draft(task, id, &args.path, bytes.into(), replaces).await };
    Ok(json!(me.carry_out(write).await?))
}

args! { List {
    task_id: Option<TaskId> = "Yours if omitted.",
    id: Option<String> = "All revisions of this one instead.",
    cursor: Option<crate::args::Within<0, 9_007_199_254_740_991>> = "",
} }

async fn list(me: Me, args: List) -> Result<Value> {
    let task = match args.task_id {
        Some(task) => task,
        None => me.row().await?.task,
    };
    let after = args.cursor.and_then(|cursor| cursor.0.try_into().ok());
    let artefacts = &me.engine.artefacts;
    let page = match &args.id {
        Some(id) => artefacts.revisions(task, id, after).await?,
        None => artefacts.list(task, after).await?,
    };
    let items: Vec<Value> = page.items.iter().map(described).collect();
    Ok(json!({ "artefacts": items, "cursor": page.next }))
}

fn described(artefact: &Artefact) -> Value {
    json!({
        "id": artefact.id,
        "revision": artefact.revision,
        "title": artefact.title,
        "format": artefact.format,
        "version": artefact.version_label,
        "folder": Some(&artefact.folder).filter(|folder| !folder.is_empty()),
        "sessionId": artefact.session_id,
        "saved": super::shape::when(artefact.published_at),
        "link": artefact.address().markdown(&artefact.title),
    })
}

args! { Read {
    link: Option<String> = "elevenex-artefact:…, alone or as a Markdown link.",
    id: Option<String> = "Or its id,",
    task_id: Option<TaskId> = "in this task, yours if omitted,",
    revision: Option<crate::args::Within<1, 1_000_000>> = "at this revision, the newest if omitted.",
    offset: Option<crate::args::Within<0, 100_000_000>> = "`next` of the last reply, to read on.",
} }

async fn read(me: Me, args: Read) -> Result<Answer> {
    let address = match (args.link, args.id) {
        (Some(link), None) => Address::parse(&link)
            .ok_or_else(|| wrong("`link` must be an elevenex-artefact link.".into()))?,
        (None, Some(id)) => Address {
            task_id: match args.task_id {
                Some(task) => task,
                None => me.row().await?.task,
            },
            id,
            revision: args.revision.and_then(|revision| revision.0.try_into().ok()),
            page: None,
            part: None,
        },
        _ => return Err(wrong("Pass either link or id.".into())),
    };
    // A link embeds its task independently of the optional taskId argument.
    if me.engine.sessions.inbox_task_managed(address.task_id).await? {
        return Err(super::inbox::denied());
    }
    let artefacts = &me.engine.artefacts;
    let offset = args.offset.map_or(0, |offset| offset.0 as usize);
    let Excerpt { artefact, text, next, part, part_found, point } =
        artefacts.excerpt(&address, offset).await?;
    let mut shown = described(&artefact);
    let others: Vec<&str> = artefact.files.iter().skip(1).map(|file| &*file.path).collect();
    shown["link"] = Value::Null;
    shown["files"] = json!(Some(others).filter(|files| !files.is_empty()));
    shown["parts"] = json!(Some(&artefact.parts).filter(|parts| !parts.is_empty()));
    shown["text"] = json!(text);
    shown["next"] = json!(next);
    shown["part"] = json!(part);
    shown["partFound"] = json!(part_found);
    shown["point"] = json!(point);
    let mut answer = Answer::from(shown);
    if artefact.format == Format::Image {
        let contents = artefacts.contents(&artefact, None).await?;
        let mime = contents.content_type.to_owned();
        answer.pictures.push(Picture { mime, bytes: contents.bytes });
    }
    Ok(answer)
}
