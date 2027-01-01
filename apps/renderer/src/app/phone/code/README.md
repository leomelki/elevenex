# Coding on the phone

Open **Tools** for a task and choose **Files**, **Changes** or **Git**. Each
screen uses the existing `CodeRoute`, `PhonePageComponent` and global tab stack.
The route includes a task ID. A file link can include a slash-separated path
and one-based line and column. A review link can include a comparison, path
and revision. The three Angular views load independently on demand.

## Files and editing

Search the current folder by **Name** or **Text**. Text search accepts literal
text with optional case and whole-word matching. It searches saved files with
the engine's ignore rules. A result opens the full file at the match. The
root folder also lists unsaved drafts for the current task.

Use **+** to create a file or directory. Use **File actions** or **Folder
actions** to rename within the parent folder or confirm deletion. Creating a
file or saving a copy sends an explicit null revision so an existing
destination cannot be overwritten. Removing a file requires its last read
revision. Only empty directories can be removed. The host's rename moves the
current entry on disk, including external changes. Resolve affected drafts
before renaming or deleting.

Tap **Edit** for the native multiline editor. Tap the line and column to
jump, use **Select** to extend a selection to lines or move to either end,
and use the code symbol key for punctuation and paired delimiters. A pair
wraps selected text. Indentation cycles between two spaces, four spaces and a
tab. Enter preserves indentation. The search control in the editor finds
literal text and can replace one selected match or all matches. Undo covers
typed edits, replacements, indentation and symbol insertion. **File actions**
returns to syntax-highlighted reading without saving.

| In the editor | Shortcut |
| --- | --- |
| Save the current snapshot | Ctrl or Cmd + S |
| Find, replace, jump | Ctrl or Cmd + F, H, G |
| Undo and redo | Ctrl or Cmd + Z, Shift + Ctrl or Cmd + Z, Ctrl or Cmd + Y |
| Outdent and indent | Ctrl or Cmd + [ or ] |
| Previous or next match from the search field | Shift + Enter or Enter |
| Close the current tool | Escape |

**Save** is explicit. The host receives the exact checkout identity, task
path, read revision and complete encoded contents. Typing during a save
starts a new unsaved change. If a reply is lost, the phone checks the file
against the submitted snapshot. It never repeats a write automatically.
For an uncertain creation, copy, rename or removal use **Check result** to
inspect the affected paths. Verify on the computer if the checkout changed.

An active foreground editor checks the engine's directory change feed every
five seconds. A matching invalidation rechecks only that document. Returning
to the app also checks a retained file. Watchers can miss ignored files and
can be unavailable. **Check disk** requests a fresh read at any time. A
conflict pauses saving and **Compare** shows both versions at the first
difference. Keep editing against the reviewed revision, use the disk version
or save the draft under a new name. Keeping a draft still requires **Save**.
A draft from a replaced checkout stays separate. Copy its text before
discarding it.

### Ask about a line

Select text in the reader or editor, or place the caret in the editor. Open
**File actions → Add to chat** and [choose a conversation](../context/README.md).
Without a selection the reader uses the linked position or line 1, column 1.
Positions use one-based lines and UTF-16 columns with an exclusive range end.
Unsaved edits are labeled. Only the reference is proposed by default. Code
quotes are optional up to 24 lines and 1,200 UTF-16 units. Larger selections
still work as locations. Private files are excluded even after reveal.

### Ownership and limits

- `CodeSession` is scoped to the live machine shell. It retains up to 12
  documents by task, checkout and file, with dirty documents pinned. It keeps
  selections, scroll offsets, wrap preferences and bounded undo history in
  memory through tab changes and lease renewal. Connect keeps eligible edits
  in its [private snapshot](../../../../../../docs/phone.md#resume-writing-in-connect).
  A fresh checkout and disk read gate recovery. Save before leaving a browser
  or a file requiring explicit reveal. The feature writes
  no file contents, search terms or commit messages to browser storage. The
  shell can remember routes, paths, focus and selection offsets.
- `code-read.ts` checks the checkout and path before accepting complete
  UTF-8 files up to 512 KiB. It preserves a UTF-8 BOM and uniform line
  endings. Mixed line endings and read-only files stay in the reader.
  Binary, invalid UTF-8 and larger content require the computer. Source
  highlighting has a separate line and token budget. Large editable buffers
  remain complete. All code renders as text.
- Filenames that commonly contain keys or secrets require an explicit reveal.
  Search hides their snippets. This is a filename check, so still review
  unfamiliar files in private.
- Folder windows are bounded to 200 entries. `FileSearch` debounces typed
  queries and stops the previous read and known search cursor. It accepts
  up to 100 names or 300 text matches, with at most 100 matches per page.
  An empty scan pauses after eight consecutive empty windows. Use **More
  results** to continue or refine the search when the host reports a limit.
- `PhoneEngine` owns the named file operations. Durable mutations receive
  distinct request identities. Leaving a screen cancels its reads and
  watchers. The task retains pending operations and uncertain outcomes.

## Changes

Switch between **Working tree**, **Branch** and **Last commit**, filter
paths, then open a file. Page controls follow the host's offsets. The first
metadata page can arrive before exact line counts. A failed count leaves the
file list usable unless its revision moved.

`ReviewReader`, `ReviewFileWindows` and `ReviewSyntax` provide the same
revision-bound unified diff and syntax spans as desktop. Expand hidden
context on either edge, hide it again, or page through a long patch. Large,
deleted, potentially sensitive and unlisted paths wait for **Show diff**.
Binary files have no text diff. **Viewed** uses the desktop
`ReviewViewedFiles` cache for the current lease, task, comparison and
revision. **Open file** opens the current working copy. A historical
comparison can differ from that file.

**Ask about hunk** proposes the comparison, exact revision, current and
previous paths and changed line ranges in the loaded hunk. The optional
quote includes only changed lines within the code quote limits. The action
requires listed file metadata and excludes confidential paths on either
side of a rename. Back from chat resumes one paused patch window, including
expanded context, on the same lease and revision. Refresh to see later changes.

Use F7 and Shift + F7 to move between changes on the page, Alt + Down or
Up to move between files and V to toggle Viewed. The footer returns to the
filtered list. A changed revision requires a fresh review.

## Git

`GitSession` uses the scoped workspace Git API directly because Tools can
open without an active conversation. All commands show the task, repository
and branch before a separate confirmation. The phone checks the current
branch and changes revision again before dispatch. Pull and push also check
the reported upstream and ahead/behind counts. The host only accepts the
task for those commands, so their preflight and execution are separate.

- **Prepare commit** uses the engine's paged commit preview. Choose working
  files or staged versions, edit file exceptions and enter a message. The
  filter only narrows the displayed page. Counts and the selection cover the
  entire checkout. Files flagged by the engine as possible secrets start
  excluded. The review shortcut shows working changes, which can differ
  from staged contents. Including flagged files also requires checking the
  acknowledgement on the final screen. A fresh preview checks the revision,
  selection totals and active sessions. A moved revision clears file
  choices and requires a new review. Commits send an explicit message,
  file selection, revision and `push: false`.
- **Rename** updates the local branch and task. **Pull** uses the configured
  upstream and Git's integration settings. It can cause conflicts. Recover
  unsaved phone drafts before either operation.
- **Push** publishes commits. The host reports the tracking branch. Git
  chooses the actual push destination from configuration on the computer,
  and that destination can differ from the tracking branch. Check it on the
  computer if unsure. Acknowledge the configured destination before
  confirming the push. Canceling clears that acknowledgement.
- A lost mutation reply blocks further commands for that task. Use **Check
  status**, inspect the branch and any remote effects on the computer, then
  acknowledge the result. A status refresh cannot prove remote delivery.

## Reproducing the preview trial

From the repository root, run `pnpm desktop:preview`. Use the gallery root
as the capture URL. The reusable scenario installs an in-memory transport
only on the gallery's preview machine. File writes and the local commit are
simulated. Pull and push are canceled at confirmation. The fixture rejects
attempts to send either remote command.

```powershell
$env:NG_BUILD_MAX_WORKERS = '2'
pnpm --dir apps/renderer exec ng test --watch=false --include 'src/app/phone/code/**/*.spec.ts' --include src/app/phone/host/phone-engine.spec.ts
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-code.mjs --url http://127.0.0.1:4310 --width 390 --height 844 --out artifacts/phone-code/trial
```

Use a fresh output directory and run native captures sequentially. Inspect
the PNGs and require `verified: true` in the capture tool's `report.json`.
For a disposable engine checkout, the server API tests
`tools::the_editor_works_in_one_state_of_the_checkout` and
`workspace::commits_what_was_chosen` exercise filesystem and local Git
behavior independently of the gallery.
