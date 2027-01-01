# Pinned conversations on the phone

Open a conversation and choose **Pin** beside Task tools. A worker opened from
Desk or a nested session can be pinned directly. **Unpin** removes the shortcut.
Archiving a conversation or closing its task makes it unavailable for new pins.

In **Threads → All**, clear the search to see pins from every project on this
machine. The first two stay above Recent. **Show all** reveals the rest. Use
**Edit** to move an entry up or unpin it, then **Done**. Pins keep their order
when work arrives. Eight is the limit. Unpin one before adding a ninth.
Removing the last pin restores the ordinary list. Search, Unread, Running,
Drafts and Archive retain their own results.

Tap a row to open its task and session. Tap the active Threads tab to return
to the list. Back restores the reading position. A chat opened from Desk
keeps its Desk return path. **Draft** means unsent writing or delivery to
check on this phone. Removing a pin keeps the draft.

## Resolution and recovery

- `ThreadDirectory` owns the current filter and the lifetime of
  `PinnedThreads`. Ordinary pages keep their own cursor. When All needs
  metadata, one scoped GET resolves up to eight missing session IDs, for
  example `/api/desktop-workspace/threads?view=all&ids=13.29`. Both phone
  gateways require distinct canonical positive safe integers and prohibit
  search, cursor and limit fields on this request.
- Lookups return active matches in request order and a null next cursor.
  The phone checks membership and the saved project, task and session
  before enabling a row. The chat checks project identity again after
  selection. Looking up metadata never opens a transcript or marks it read.
- Live session and task events patch the bounded rows, including changes
  arriving during a read. Reset, project and restoration signals are batched.
  Leaving All cancels a pending read. A new lease invalidates the cache.
  Refresh at the top of Threads checks the pins again.
- Archived, missing and inaccessible IDs may be indistinguishable. They
  remain removable by task and chat number. A failed read offers Retry.
  An older machine can resolve exact matches from the active page only.
  Reconnect to verify a new scope before opening a pin.
- `PhoneDevice` owns `PhonePins`. The machine's `pins` value is at most
  512 characters of JSON containing ordered `[projectId, taskId, sessionId]`
  triples. Names, draft content, status, credentials and lease IDs are
  excluded. Browser storage is local to the HTTPS origin and machine.
  Confirmed browser disconnect clears that machine's pins, drafts and
  navigation. A conflicting browser write asks you to check the latest order.
- Connect uses the private, revisioned device snapshot for this enrollment
  and machine. A failed receipt uses the shell's **Retry save** recovery.
  Leaving the workspace or disconnecting retains pins. Native account
  sign-out or local enrollment revocation removes the enrollment directory.
  An abrupt process exit can lose uncommitted changes.

## Local trial

Run `pnpm phone:test` from the repository root. For a visual trial use the
[desktop capture runner](../../../../../../scripts/desktop-capture/README.md)
with the component preview. The scenario installs its own lookup fixture in
the disposable window. The ordinary gallery alone does not emulate lookup.

```sh
pnpm --dir apps/renderer exec ng serve --build-target renderer:build:component-preview --host 127.0.0.1 --port 4467
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-pinned.mjs --url http://127.0.0.1:4467 --width 390 --height 844
```

Use separate terminals, serialize native runs with the other phone trials,
and stop the preview afterward. The scenario pins a worker outside the first
page, switches projects, fills all eight slots, changes order, interrupts
the disclosure, renews the connection and removes an archived worker.
Check the PNGs and the runner's `verified` field. The [offline Connect
trial](../../../../../../docs/phone-trial.md) covers the production host and
workspace lifecycle with a disposable engine.
