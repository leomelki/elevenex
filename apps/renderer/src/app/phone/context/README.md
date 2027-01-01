# Phone draft context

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

Follow the [phone chat capture instructions](../chat/README.md#disposable-trial) with the preview on port 4459. Inside the same `Local\ElevenexPhone24Capture` mutex run the following command.

```powershell
pnpm desktop:capture scripts/desktop-capture/scenarios/phone-element.mjs --url http://127.0.0.1:4459 --width 390 --height 844 --out artifacts/phone-element/capture --timeout 180
```

Use a fresh output directory. Inspect the PNGs and require `verified: true` in `report.json`. The scenario uses a local checkout fixture and checks the attachment destination, existing draft and file, removal, discard, keyboard and touch, both themes, interrupted motion and reduced motion. It checks for unexpected page input, browser commands and chat actions. It uses no live account, agent or device.
