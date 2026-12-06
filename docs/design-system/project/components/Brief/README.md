# Brief (draft)

The artifact behind a decision, written for someone with none of the context: a `surface-sunken` well with “BRIEF”, what it was written from and how long it takes to read (“From 2 sessions · 40 s read”), a title, two or three sentences on what is going on and why it's yours (numbers over adjectives; code in `code` spans), the evidence as chips, and an optional excerpt.

- **Evidence chips** open what they name: a metric (“coupon_v1_calls 18.4k in 7 days”), a file (mono), a session at a turn, a PR, a link.
- **The excerpt** is a few diff or log lines with their file, shown on demand (“Show the excerpt”), open by default in Needs you.

**Provide:** `brief` (`{ id, title, summary, evidence: [{ kind, label, detail }], excerpt: { label, lines }, source }`), `open` (the excerpt, initially); `openEvidence(evidence)`.

- Do let a helper agent write it from the transcripts, so the lead's own context doesn't grow; the lead checks it and attaches it by id.
- Do keep it under a minute to read. If it needs more, it's a plan, not a decision.
- Don't repeat the options: what each changes belongs on the option.
