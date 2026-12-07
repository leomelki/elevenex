# Brief

The durable record behind a decision, written for someone with none of the context. Implementation: `apps/renderer/src/app/leads/decisions/brief.component.*`; plan §4.6 and §6.8.

A `surface-sunken` well with “BRIEF”, what it was written from and how long it takes to read (“From 2 sessions · 40 s read”), a title, two or three sentences on what is going on and why it's yours (Markdown; numbers over adjectives; code in `code` spans), the evidence as chips, and an optional excerpt.

- **Evidence chips** (10 at most) open what they name: a metric, a file (mono), a session at a turn, a PR, a link or an artefact. Each chip's accessible name says its kind (“Pull request: #1931: checks ✓”).
- **The excerpt** is a few diff or log lines with their label, shown on demand (“Show the excerpt”, `aria-expanded`/`aria-controls`), open by default in the queue. It is scrollable and keyboard-focusable; added and removed lines use the diff tokens.

**Provide:** `brief: Brief` (`{ id, title, summary, evidence: [{ kind, label, detail?, target? }], excerpt?: { label, lines }, source }`), `excerptOpen` (initial; the reader owns it afterwards), `idPrefix` (distinct per mounted instance). **Outputs:** `openEvidence(evidence)`, `openFile(path)` and `openLink(url)` from the summary's links.

- Do let a helper write it from bounded inputs, so the lead's own context doesn't grow; the lead attaches it by id. A brief referenced by a decision is immutable; a correction is a new version.
- Do keep it under a minute to read. If it needs more, it's a plan, not a decision.
- Don't repeat the options: what each changes belongs on the option.
