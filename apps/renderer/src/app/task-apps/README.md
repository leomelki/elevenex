# Task apps

`TaskAppsComponent` is the Apps panel of a task, and also the window that shows only
one app (`standalone`, opened as `/app-window`). [Task apps](../../../../../docs/task-apps.md)
says what people and agents can do with it.

## What it owns

- The list comes from `taskAppList`. It is read again when the workspace stream says
  that the task's apps changed (`changes`). A window of its own gets no such stream and
  reads every 2.5 seconds. Nothing is read while the window is hidden. Replies for a
  task that is no longer shown are dropped; the last lists of four tasks are kept so
  that coming back shows them at once.
- Selection. A link selects its app once and reports `linkHandled`; an app it names
  that does not exist is said so, never replaced by another. When the app that is
  looked at ends and another one runs, the panel follows. What somebody chose stays.
- Ended apps stay to be looked at and launched again, the last two with a tab. `idle`
  says that the task has none at all, and the workspace shows Changes instead.
- The command of a request, which is shown so that arguments can be told apart and
  nothing in them is invisible.
- Output, read from where it stopped while it is open, 256 KiB of it.

`app-recovery.ts` words problems and decides nothing. A refusal comes with the
engine's own words. If an answer was lost, the words say that it may have happened.
`TaskAppSetupComponent` guides through what a machine needs first.

## The picture

`AppStreamComponent` opens one `taskAppView` for as long as it is mounted and the
window can be seen. `taskAppShown` checks everything that arrives.

- Pictures go through `H264Decoder` onto a canvas, and each is reported as `seen` once
  it is painted. The engine sends no more until then, so nothing has to be buffered or
  measured here. Pictures may change their size at any time.
- Input is for the `scene` of the picture that is shown, and the engine refuses it if
  other windows have taken its place meanwhile. Pointer moves are sent once a frame and
  always before what is done there. Text comes from a hidden text field, so keyboard
  layouts, dead keys, input methods and paste work; other keys are sent as keys, with
  their letter, because shortcuts go by that.
- Leaving, blur, a refusal and any interruption let go of all keys and buttons.
- A lost connection is opened again three times, then only when asked. While there is
  no window, or the machine is locked, the connection stays and the panel waits.

## Checks

- `ng test --include "src/app/task-apps/**/*.spec.ts"`.
- `/task-apps` in the preview stands in for the desktop. With it running,
  `scripts/desktop-capture/scenarios/task-apps.mjs` shows every state in both themes,
  and `task-apps-native-video.mjs` plays a stream recorded on a Mac.
- `scripts/desktop-capture/scenarios/real-app.mjs` runs a real app with the real engine.
