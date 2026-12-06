# Task artefacts

The **Artefacts** side panel collects documents and visualizations published by
agents in the same task. The compact picker and the expanded folder outline
show published titles and virtual folders. A publication saves a snapshot on the
task's machine. It remains available when the source file changes, the checkout
is released, or a conversation is archived. Deleting the task deletes its
publications. An `elevenex-artefact:` link identifies a saved revision.
Opening the link uses the reader's existing Elevenex access to the task.
All conversations in that task can refer to the same snapshot.

Open an artefact from the panel or from a chat button. Use the zoom controls,
the part picker and the document's scroll area. In a wide Artefacts view, use
**Collapse artefact sidebar** in the top-left corner to give the document more
room. Choose artefacts and parts from the toolbar while the sidebar is
collapsed, or use **Expand artefact sidebar** to bring back the folder outline.
Charts have a point readout,
keyboard inspection and a data table. Select document text or a chart point, then
choose **Mention in chat** to stage a revision link in the current draft. You
can edit the reference and quote before sending. **Copy reference** copies the
same Markdown link for later use.

The version picker lists saved versions of the selected artefact, from newest
to oldest. Each version has a number such as **v1** or **v2** and can also have
a short label. Selecting a version opens its own snapshot and leaves the
latest publication in the folder catalogue.

## Agent quick start

Call `save_task_artefact` from a coding session. Choose the human-facing title,
a stable ID and optional virtual folder. Set `entry: true` for the document a
reader should start with in that folder. Send the returned `chatLink` on its own
line to give the user an **Open** button.

Save short explanations, decision briefs and self-contained diagrams inline.
For generated files, including explanations, review material and drafts, use
your normal editor, shell or file tools in the task's managed directory by
default. Elevenex supplies the absolute path and
adds it to the native working directories for Codex and Claude coding sessions.
The checkout remains the current directory and each harness still applies its
current permissions. Save with `source: "managed"` and a relative `path`.
Use chat or the harness question tool to collect a decision.

In a harness without native directory integration, `write_artefact_file` can
save a relative `path` and UTF-8 `content`. Set `encoding: "base64"` for
binary bytes. It returns a `fileRevision` that you can pass as
`expectedFileRevision` on a subsequent write.

The managed directory is
`<ELEVENEX_DATA_ROOT>/artefacts/<projectId>/<repoId>/<taskId>/` on the task's
machine. Sessions in the task share it across checkout changes. Finishing a task
preserves its drafts and publications. Permanent deletion cleans up its
managed files. Published snapshots live in SQLite and stay at their saved
revision when the source changes.

Create artefacts in the checkout only when the user wants them in Git and they
belong with the project. Save a snapshot with
`source: "checkout"` and a checkout-relative path. Existing calls that omit
`source` retain checkout-relative path handling.

For a working example, call `artefact_format_guide` with an optional `intent`:
`decision`, `benchmark`, `walkthrough`, `diagram`, or `interactive`. Each
`recipe.example` is a complete set of publish arguments. Adapt its content,
use a project design system, or author a completely custom artefact.

### Interactive charts with one call

Give the viewer the data. It draws the chart, adds a legend and supports
keyboard navigation and point references.

```json
{
  "id": "retry-latency",
  "title": "Retry latency by concurrency",
  "folder": ["Release evidence", "Performance"],
  "entry": true,
  "format": "chart",
  "chart": {
    "type": "line",
    "unit": "ms",
    "labels": ["1", "16", "128"],
    "series": [
      { "label": "Before", "values": [42, 65, 222] },
      { "label": "After", "values": [40, 48, 80] }
    ]
  }
}
```

Use `"bar"` for a comparison. Supply one value per label in each series, up to
60 labels and six series. A chart reference can point to `series-0` or
`point-1-2` using zero-based indices.

### Documents, images and diagrams

- Use `format: "markdown"` with `content` for short reports. The first 24 level
  1–3 headings supply addressable sections. Tables and code blocks use the
  desktop's Markdown renderer.
- Use `format: "html"` with `content`, a source-relative `path`, or the HTML
  bundle described below. Use CSS, inline SVG, images and native disclosures
  such as `<details>`. Supply `parts` such as
  `[{ "id": "results", "label": "Results" }]` and give the corresponding
  element `id="results"`.
- Use `format: "image"` for a PNG, JPEG, WebP or GIF file or inline base64, and
  `format: "text"` for logs and plain text. Text entries are limited to 512 KiB
  and raster images to 2 MiB. Imports copy regular files from the selected task directory.

### HTML preview

For a styled single-page document, pass an HTML fragment as `body`:

```json
{
  "id": "rollout-review",
  "title": "Rollout review",
  "format": "html",
  "body": "<main><h1>Start with one pool</h1><section id='evidence'><h2>Why this pool?</h2><p>It handles the smallest share of traffic and has a dedicated rollback switch.</p></section></main>",
  "parts": [{ "id": "evidence", "label": "Evidence" }]
}
```

The generated page includes a viewport and embedded, theme-aware styles for
headings, tables, figures, captions, quotations, code and native controls.
Desktop chat supplies the active Elevenex theme when sending an agent a message.
For ordinary explanations and reports, use the built-in styles or a single
palette suited to that theme. Create or test both themes when the user asks for
them or the design work calls for them.
Use the optional `result` class to emphasize a measurement or calculated output.
Normal author CSS overrides the defaults. Supply the visible heading and the
language of your content (for example `<main lang="fr">`). The saved HTML
contains the styles it was published with. Full pages, designs with their own
branding, and bundles continue to use `content` or `path`. The usual panel is
440 px wide and readers can expand it.

To reuse the kit in a custom bundle, call `write_artefact_file` with
`{"path":"review/document.css","asset":"document-v1.css"}`. Link
`document.css` from your page, and include it in `files` when publishing
with `source: "managed"` and `bundleRoot: "review"`. The file is editable
and uses normal managed-file revision checks. No package install is required.

To check a draft, pass the same publish arguments to `check_artefact`. It
imports the candidate under the normal task and size limits and reports the
file count and payload bytes. For HTML it inspects static `src`, `poster`,
stylesheet/link and anchor references across the listed HTML pages, and
declared part IDs on the entry page. Findings include the page and target,
with at most 30 returned. This read-only check neither creates a revision nor
reserves one. CSS URLs, JS imports, dynamically created elements, responsive
image candidates, external availability, layout and behavior need a browser check.

The desktop serves the HTML at a private HTTPS origin. Inline scripts,
modules, styles, native controls and frames use the browser's normal HTML
loading behavior. An iframe can embed `srcdoc` or another HTML page in
the bundle. Use relative URLs for resources, including script imports and
`fetch()` requests. The preview serves the saved bundle and public HTTPS resources. Private
network access, workers, popups and native permissions remain blocked. Remote
servers retain their CORS and embed policies. Agents can call
`artefact_format_guide` for supported formats.

### Linked HTML pages

Choose one entry page and list the other files the page needs. This publishes
one item in the virtual folder and saves all listed files in the same version.

```json
{
  "id": "release-review",
  "title": "Release review",
  "format": "html",
  "source": "managed",
  "bundleRoot": "release-review",
  "path": "index.html",
  "files": ["details/metrics.html", "shared/styles.css", "images/chart.png"]
}
```

Inside `index.html`, use `href="details/metrics.html"`,
`href="shared/styles.css"` on a stylesheet and `src="images/chart.png"`
on an image. Inside a nested page, use relative links such as
`../index.html` to return to the entry. Each snapshot can hold up to 64
files and 3 MiB total. Bundle types include HTML, CSS, JS, MJS, JSON, images,
fonts, audio, video, PDF and text documents. List each file relative to
`bundleRoot`. The published version contains only the listed files. Use
URL-safe file names with forward slashes. References from a linked page preserve that page
inside its saved version.

Use `list_artefacts` to find the current revision, `list_artefact_versions` to
browse earlier versions, and `read_artefact` to inspect a reference. Pass
`expectedRevision` and the same ID to publish another version. Add
`versionLabel` to describe the change.
Earlier links continue to open their saved revision. A link has the form
`elevenex-artefact:taskId/id@revision#part`, optionally with
`?page=details/metrics.html` before the fragment. Supply `page` or `part` to
`read_artefact` for the corresponding bundled page, Markdown section or chart point.
When the user mentions a publication, pass the whole Markdown link or its
`elevenex-artefact:` destination as `link` to `read_artefact`. This opens the
referenced version directly, including its page and part. Continue long reads
with the returned `next` as `offset`. For HTML part links, offsets are relative
to the element's saved source. If an ID exists only after a script runs or
is missing, `htmlPartFound: false` accompanies the page source as a fallback.
Image reads return metadata by default.
Set `includeImage: true` to inspect the saved image as an MCP image attachment.

## Desktop boundary

Artefact reads use named, scope-bound IPC and authenticated engine routes.
The engine advertises `taskArtefacts` and sends bounded task invalidations
through the existing workspace revision wait. The catalogue pages metadata and
loads content only for the selected document.

HTML runs in an isolated, window-owned sandbox on a fresh HTTPS origin
for each preview lease. Page scripts and frames have access to their own
bundle. The router checks the owning window and live lease for every
request. The Electron shell keeps its separate CSP and preload boundary.
The viewer accepts only bounded UI messages for readiness and selection.
Markdown, text, raster images and charts render through their
native desktop components.

`@elevenex/artefact-preview` turns a validated snapshot into document and
asset responses, decoding bundled files on first use. Electron main owns
private URL routing, window ownership, revocation and public HTTPS filtering.
The Angular viewer receives the document URL through its scoped artefact client.
