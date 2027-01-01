# Phone draft context

## Ask about code or a saved report

1. In Files, put the caret on a line or select text, then open **File actions → Add to chat**. The reader also accepts a text selection or the location from a search result. In Changes, use **Ask about hunk** beside the matching lines. In Artefacts, choose **Add to chat** on the saved version, or select text and choose **Ask about selection**.
2. Check the project and task. Choose an existing conversation from that task. Back or Cancel returns to the source. No session is created.
3. Review the thread, your existing draft and the proposed reference. **Preview and include excerpt** is optional. Check every quote for private information or instructions. **Remove excerpt** switches back to the reference alone.
4. **Add to draft** keeps the reference alongside your writing. Tap **Edit reference** above the composer to change or remove the appended text. Multiple references share that editor. Only **Send** or **Queue** combines the text and submits it. A changed workspace or lease can make a reference unusable. Remove it and review the source again.

The chooser uses the current route and the same `ThreadChoiceComponent` and `DraftHandoff` as browser images. The editor and review supply bounded text from their loaded views. The report reader uses the shared revision link format. No upload, clipboard operation or file write is needed. The staged text belongs to the resident conversation draft in `ChatWriting`, separate from device-saved message text. It can be lost on eviction, reload or sign-out. After explicit submission, normal delivery recovery and retention apply.

## Share part of the task browser

1. Open **Tools → Browser** and open the active tab you control. Wait for the page to paint. Tap the target icon, **Select part of page for chat**. The browser stays connected while you work on a still picture. Finish any pending browser request separately.
2. Drag a rectangle around an element or tap to center a box. With a keyboard, use the arrows to move and Shift with the arrows to resize. **Review image** shows the exact crop. Check for private details, including visible credentials. **Adjust area** returns to the same picture. **Cancel** discards it.
3. Choose a conversation in this task. Review its name, number, existing draft and image. **Discard image** leaves the conversation unchanged. **Add to draft** uploads the JPEG to the paired machine through chat attachments, keeping the unsent text, mentions and other attachments. Read-only conversations and agents without image support cannot add it.
4. Use **Add context** to remove the image or retry an interrupted upload. Removing an attachment excludes it from the prompt. Completed uploads follow the machine’s usual retention policy. Only a separate **Send** or **Queue** submits a message. Back from chat returns to the task browser, where opening the live viewer again is explicit.

## Boundaries

The host broadcasts `picked` and agent selections in shared state. Neither the picker command nor the pointer receipt binds a snapshot ID to a particular viewer gesture. A stale or concurrent pick could belong to someone else. Both phone gateways therefore withhold these selections and reject starting host pickers. Desktop element pins and agent-requested element sharing still require the desktop.

The phone crops the current painted task page locally. It freezes at most 1600 pixels per side, encodes the selected pixels as a JPEG at quality 0.75 and rejects images over 750,000 bytes. Stream resolution limits detail. There is no live locator, DOM, source hint, page URL, agent handoff or automatic redaction. Select only pixels you intend to share. A changed tab, generation, display epoch, control, task, connection or foreground state invalidates the selection before leaving the viewer. Later page changes cannot replace the reviewed image.

`ThreadChoiceComponent` uses bounded, cancellable Threads pages, checks task and project identity and excludes archived conversations. An older machine without the directory shows loaded conversations in the task. `DraftHandoff` pairs the context in memory with one workspace, lease, task, session and route object. Pending navigation expires after 30 seconds. Chat rechecks the live selection and capabilities before staging. History and phone storage receive no selection, URL or image. Staged attachments share the lifetime of the existing resident draft and do not survive reload.

## Local trial

For code, changes and saved reports, follow the [phone chat capture instructions](../chat/README.md#disposable-trial) with the gallery on port 4463. Run this command inside the same `Local\ElevenexPhone24Capture` mutex.

```powershell
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-context.mjs --url http://127.0.0.1:4463 --width 390 --height 844 --out artifacts/phone-context/capture --timeout 180
```

The trial uses a disposable code workspace and saved HTML bundle. It checks same-task filtering with foreign and archived rows, keyboard return, unsaved selection, revision and hunk details, Back to expanded context, interrupted draft review, editing, removal and the absence of chat, upload, checkout or clipboard actions. Inspect the light and dark PNGs, including 320px with enlarged type and reduced motion. Require `verified: true` in the output directory’s `report.json`. Use a fresh directory for each run.

### Browser images

Follow the [phone chat capture instructions](../chat/README.md#disposable-trial) with the preview on port 4459. Inside the same `Local\ElevenexPhone24Capture` mutex run the following command.

```powershell
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-element.mjs --url http://127.0.0.1:4459 --width 390 --height 844 --out artifacts/phone-element/capture --timeout 180
```

Use a fresh output directory. Inspect the PNGs and require `verified: true` in `report.json`. The scenario uses a local checkout fixture and checks the attachment destination, existing draft and file, removal, discard, keyboard and touch, both themes, interrupted motion and reduced motion. It checks for unexpected page input, browser commands and chat actions. It uses no live account, agent or device.
