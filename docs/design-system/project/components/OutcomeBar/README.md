# OutcomeBar

What a finished turn left behind, under its answer: one quiet card. Its header says how much changed (“3 files changed +122 −10”) and holds the one next action, usually Review. Under it, the files as aligned rows (`FileChip` rows: status letter, name first, leaf folders muted, line counts at the end), at most three, then “N more files”. Each row opens the Changes review (`DiffReview`) at its file; Review and “N more files” open it at the first file not yet viewed. A turn's own footer uses the same card, with side chat · fork · copy beside it on hover.

**Provide:** `files` (`[{ path, add, del, status }]`), optional `filesTotal`, `diff` (line totals when `files` is partial), `action`, `actionIcon`, `max`.

- Do list files in the order they matter (most changed first), not alphabetically.
- Do show workspace-relative paths; absolute ones are shortened to their last folders, with the full path on hover.
- Don't show an outcome bar for turns that changed nothing.
