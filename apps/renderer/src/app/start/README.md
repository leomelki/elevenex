# The chat that work begins in

Everything starts with a message. `StartChatComponent` shows before the machine is ready, when
there is no project, and for **New**, `N` and a Desk without goals. `leads.creating` is the signal
for it. `MachineWorkspaceComponent` mounts it, and puts the real conversation behind it.

| | |
| --- | --- |
| `StartStore` | What is written, where it starts, who answers, and what became of the message. One per connected workspace, longer lived than the view |
| `StartAgents` | The cards and the agent of the first message, from `StartOptions` |
| `start-place.ts` | Places, the sentence about them, and the search |
| `StartMemory` | What outlives the window, and what the next first frame can show |
| `OlderStart` | The same on an engine without `workspaceStart` |
| `StartHandover` | Motion between the start view and the conversation |

The view is made of `ex-session-welcome`, which new sessions use too, `ex-chat` and `ex-composer`.
Change the question, the cards or the composer there, never here.

## The message

- It is on screen in the frame after Enter and goes as soon as the machine can take it. Nobody has to
  wait, choose a project or know what one is.
- A definite refusal keeps the text, says why and offers one action. The pencil on the message gives
  it back to the field. Another place is another request with another ID.
- A lost reply is asked for again with exactly the same request, three times, and after that when
  somebody asks. `requestId` makes that safe. Never build a new request for an attempt whose outcome
  is not known.
- It starts where the line under the field says. That is what somebody picked, or the project in the
  rail, or what the message itself names (`writtenPlace`), or else what was used last. A pick is for
  one message.
- A name in the message counts when it is marked as one: in quotes, after `@`, in a path, or beside the
  word repository or project. Unmarked it counts with a hyphen or a digit, or right after a word like
  `in` if only one repository has that name. Very common names such as `app` or `docs` have to be marked.
  The engine reads by the same rule (`apps/engine/crates/work/src/find/mention.rs`). Change both
  together, with an example in the `mentions.json` beside it, which the specs of both read.
- An address or a folder in the message is left to the engine, which finds or clones it. An address
  from the list of places is cloned, and a folder without Git is set up, as a project before the
  start. After a lost reply the repository is looked for. It is not made again unless somebody says
  so.
- Without a pick the usual agent answers, or the next one if that cannot, because nobody is signed in
  for example.
- Files are checked against the limits when they are added and uploaded to the conversation in the
  receipt, under the IDs that were announced.
- `WorkspaceTask.start` has the text until the agent has it. `messageOf(task)` turns that into the
  `firstMessage` of `SessionChatComponent`, so a reload and a second window show the same.

Writing and a message on its way are kept by the main process (`startWritingRead`, `startWritingSave`),
for each machine. They outlive the window, the app and a crash:

- A message leaves for the disk with the Enter that sent it. Its exact request is on the disk before it
  goes to the engine, so after a restart it is looked up with that request and never sent as another one.
- One window has it at a time. What a closed window had goes to the next window that opens the machine.
- A repository that was being cloned is looked for first.
- Files are not kept. A message whose files had not been announced yet goes back to the field, and the
  files are named. If the disk cannot be written, the view says so and sends all the same.

Presets and whether there were goals are in `localStorage`, for the first frame.

## The handover

`openSession` selects the conversation, which renders behind the start view. As soon as it has the
same message, mostly while the workspace still gets ready, the start view goes in one frame, the
conversation starts where the message was seen and glides to its place, and the field keeps its text,
focus and caret. The page is that of a lead from then on. An older engine does not say that a lead
comes, so there the start view waits for the heading. Reduced motion puts it there at once. The tool rail waits for the first conversation,
because it would push the chat aside.

## Where somebody lands

| | |
| --- | --- |
| First run, or nothing here yet | This chat |
| A conversation was open | That conversation. The view stays if somebody wrote meanwhile |
| Goals, and nothing open | The Desk |
| No goals | This chat, once for each machine. Escape leads to the Desk |

Escape keeps what was written. A project picked in the rail changes where it starts.

## Trying it

`/start?state=…` in the preview runs the whole app on a controlled engine: `connecting`, `many`,
`none`, `sending`, `cloning`, `failed`, `offline` and `older`. `&standalone` hides the buttons and
`&keep` shows what the next window would bring back. `preview/start/start-engine-fixture.ts` answers as the
engine does.

```sh
pnpm desktop:capture scripts/desktop-capture/scenarios/start-chat.mjs --url http://127.0.0.1:4310
```

It follows the message frame by frame from Enter to the conversation, and measures the time to a
focused field and to the visible message.

`scripts/desktop-capture/scenarios/first-run-real.mjs` goes the same ways with a real engine. Its parts
`typing`, `closing` and `crash` write on through the handover, close the window and end the engine.
