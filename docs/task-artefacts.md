# Task artefacts

The **Artefacts** side panel collects documents and visualizations published by
agents in the same task. The compact picker and the expanded folder outline
show published titles and virtual folders. A publication saves a snapshot on the
task's machine. It remains available when the source file changes, the checkout
is released, or a conversation is archived. Deleting the task deletes its
publications.

Open an artefact from the panel or from a chat button. Use the zoom controls,
the part picker and the document's scroll area. Charts have a point readout,
keyboard inspection and a data table. Select document text or a chart point, then
choose **Mention in chat** to stage a revision link in the current draft. You
can edit the reference and quote before sending. **Copy reference** copies the
same Markdown link for later use.

The version picker lists saved versions of the selected artefact, from newest
to oldest. Each version has a number such as **v1** or **v2** and can also have
a short label. Selecting a version opens its own snapshot and leaves the
latest publication in the folder catalogue.

## Agent quick start

Call `publish_artefact` from a coding session. Choose the human-facing title,
a stable ID and optional virtual folder. Set `entry: true` for the document a
reader should start with in that folder. Send the returned `chatLink` on its own
line to give the user an **Open** button.

Publish short explanations, decision briefs and self-contained diagrams inline.
When a document needs source files, use your normal editor, shell or file
tools in the task's managed directory. Elevenex supplies the absolute path and
adds it to the native working directories for Codex and Claude coding sessions.
The checkout remains the current directory and each harness still applies its
current permissions. Publish with `source: "managed"` and a relative `path`.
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

For maintained docs or other files that should be versioned with the project,
write them to their usual location in the checkout. Publish a snapshot with
`source: "checkout"` and a checkout-relative path. Existing calls that omit
`source` retain checkout-relative path handling.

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
with the returned `next` as `offset`. Image reads return metadata by default.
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
