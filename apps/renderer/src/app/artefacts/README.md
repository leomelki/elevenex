# Artefacts

Presentational components for the task **Artefacts** side view: agent-published
pages, documents, text, images and charts in task-scoped virtual folders. Import
`ArtefactsComponent` (`ex-artefacts`) from `index.ts`. The feature store
(`artefact-store.ts`) owns paging, leases, cancellation and stale-reply checks;
these components only show supplied data and emit intent.

## `ex-artefacts`

| Input | Meaning |
| --- | --- |
| `items: readonly TaskArtefact[]` | The loaded, bounded catalogue window, in backend order. |
| `selected: TaskArtefactAddress \| null` | The chosen artefact, optional revision and part. |
| `document: TaskArtefactView \| null` | The open view. Shown only when its task, id and requested revision match `selected`; anything else counts as loading. |
| `loading`, `error`, `more` | Catalogue/document state. `error` replaces the viewport with *Try again*. |
| `olderWindow` | The rolling window moved past the newest artefacts; shows *Back to latest*. |
| `canMention` | A session can receive a mention. Copy reference is always available. |
| `copiedCode`, `notice` | Host feedback: the Markdown code block just copied, and a short status line such as “Reference copied”. |
| `versions: readonly TaskArtefact[]` | One bounded page of the open artefact's versions, latest first. Entries for another task/id are ignored, so a stale page is never shown. The ordinal `v<version>` is always shown (`rev <revision>` only when no ordinal is supplied; revisions are a task-wide sequence). An optional `versionLabel` appears beside it in the menu and in the chip's tooltip and accessible name, as in `v2 · Full concurrency run`. |
| `versionsMore`, `versionsLoading`, `versionsError` | Version paging state. An error replaces the pending row with *Couldn't load versions. Try again* and the message. |

| Output | Payload |
| --- | --- |
| `selectedChange` | `TaskArtefactAddress`. Choosing from the catalogue (outline, switcher, ⌥↑/⌥↓) omits `revision`, so it opens the latest; choosing a part keeps the revision being read. A cleared part omits `part`. While an older revision is open, *View latest* drops the revision and keeps the part if the latest still has it. A version row emits its exact `revision`, keeping the part if that version lists it; the catalogue's latest row behaves like *View latest*. |
| `loadMore`, `latestRequested`, `retry` | `void` |
| `loadVersions` | `boolean`. `false` asks for the first page: when the version menu opens with no page for the open artefact, or with a page older than the catalogue's latest revision, and from *Try again* before any page loaded. `true` asks for the next page (*Show more*, or *Try again* after a page). Reopening the menu with a current page emits nothing. |
| `mentionRequested`, `copyRequested` | `{ part?, quote? }`: the selected text and the part it starts in, otherwise the selected part, otherwise `{}`. |
| `codeCopyRequested` | The text of a Markdown code block. |

## Layout and interaction

- A 36px toolbar and one viewport. Below 720px container width the folder
  switcher (a CDK menu grouped by folder) opens artefacts and a quiet part
  dropdown lists `parts`; from 720px a 228px folder outline replaces both, with
  parts hanging under the open artefact. Below 420px zoom folds into one menu.
- A compact mono version chip showing the ordinal (`v3`, accent while an older version is open)
  sits after the title at every width and opens a CDK menu of versions, latest
  first, with *Latest*, publish time and a check on the version being read.
  CDK closes a menu when an item triggers, so *Show more* and *Try again*
  reopen it on the pending row and then move focus to the first new version
  (or to *Try again* if the page fails). Dismissing the menu cancels that move.
- The outline has one roving tab stop (↑↓, Home, End). ⌥↑/⌥↓ open the
  previous/next artefact in folder order anywhere in the view.
- Zoom is 50–200%, 100% meaning fit at the default responsive width. − / + step
  through presets; the percentage resets to fit; Ctrl/⌘ + wheel or pinch scales
  smoothly; Ctrl/⌘ + = / − work while focus is inside the view (⌘0 stays All
  projects). Zoom is remembered for the last 50 artefacts; the view keeps its
  centre while it scales. Markdown and text reflow with CSS `zoom`; images fit
  without enlarging, then scale and pan by drag; charts widen and scroll.
- Selected text in a native document shows a *Selection* chip and turns Mention
  and Copy into selection references. Placing a caret in the document or
  opening another artefact or revision clears it.

## Formats

For a web deployment, provide `ARTEFACT_PREVIEW_DOMAIN` at application
bootstrap with the trusted preview host suffix. Desktop uses the built-in
`invalid` suffix. Both hosts supply the same `TaskArtefactView` to the panel.
The store accepts an `ARTEFACT_CLIENT` provider with four named operations
for catalogue pages, version pages, document opens and releases. Desktop uses
the preload bridge by default. A web shell can bind those operations to its
authenticated application server and reuse the store's stale-reply handling.
See the [host and lease contract](../../../../../docs/task-artefacts.md#hosted-html-previews).

- **html**: `ArtefactFrame` hosts a sandboxed browser document at a private,
  unique HTTPS origin. Author scripts and bundled frames run at that origin.
  The viewer accepts bounded preview messages only from this frame window
  and its lease origin. It sends theme, zoom and part updates to that exact
  origin. Without a `ready` message within 2.5s of `load` (or 15s overall),
  the view shows “… didn't open” with *Try again*. A late `ready` still
  recovers the page.
- **markdown**: the shared `Markdown` renderer per section from
  `markdownArtefactSections`, so part ids match the backend. No resolver or link
  handlers are bound: file, web and media links stay inert. A revealed part
  scrolls into view with one fading accent ring (held 1.5s under reduced motion).
- **text**: wrapped monospace. **image**: strict base64 PNG/JPEG/GIF/WebP data
  URLs only.
- **chart**: `ArtefactChart`, native SVG with no library: a sentence summary, a
  legend for two or more series, a fixed-height value readout (pointer or arrow
  keys, Enter references the value) and a data table disclosure. Parts are
  `series-<i>` and `point-<i>-<j>` (zero-based series and label). Series colours
  are existing tokens, in the order that best clears adjacent colour-vision and
  normal-vision separation in both themes; identity is always also named.

## States

Empty task (“No artefacts yet”), loading skeleton (after 150ms), refreshing
progress line over the open view, failure with *Try again*, untrusted address
(“This artefact can't be shown here”), and “Choose an artefact” when the
catalogue is loaded with nothing selected.
