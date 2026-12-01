# FileChip

A file a turn changed: the file name first, its folder muted, the line counts. Clicking it opens the file in the Changes view. As a `row` it is one aligned line of `OutcomeBar`, with the status letter (M · A · D) in a fixed column; as a `chip` it sits inline among other metadata, added files showing a plus. Long or absolute folders keep only their last three folders (`…/backend/src/codex-runtime`); the name never gives way before its folder, and the full path is the tooltip.

**Provide:** `path`, `add`, `del`, optional `status` (`M` · `A` · `D`), `appearance` (`chip` · `row`).

- Do keep at most three per turn, then “N more files”; the Changes view has the full list.
