# Elevenex

If your current setup is part tab cemetery, part terminal zoo, and part "wait, which repo was this note even for?", Elevenex is the cleanup pass. It keeps your terminals, sessions, documents, browser flows, and repo context structured around the actual project they belong to, so you can stay locked in instead of rebuilding your mental state every time you switch tasks.

It is built to replace the usual pile of editor windows, terminal tabs, browser tabs, sticky-note docs, and scattered git tools with one project-centered workspace that does not fry your focus.

## What It Does

- Organizes work as `project -> task -> session`. Repositories belong to projects.
- Lets you keep multiple coding sessions open and jump between them without losing context.
- Creates named tasks for implementation, investigation, or review, starting from a new branch or an existing local or remote branch.
- Chooses a clean environment automatically, keeping concurrent tasks isolated. Task names can change independently of their branches.
- Finishes and reopens tasks without losing their branches or conversations. Checkouts with local edits remain reserved; clean managed checkouts can be reused.
- Talks to Claude Code, Codex, OpenCode, Pi and Antigravity, so agent sessions feel like a first-class part of the app instead of just another terminal tab.
- Brings code editing, terminal access, git context, and browser-based workflows into one place instead of scattering them across five apps.
- Makes it easier to review diffs, manage commits, and stay on top of branch-level work while you code.
- Keeps browser-based flows contained inside the app, with isolation designed to avoid leaking the wrong cookies or auth state between contexts.
- Stores workspace state on the machine where the work happens. Conversations stay in the files of each agent, so one you continue in a terminal still shows up.

## Use Elevenex on a phone

[Get started with Elevenex Connect](docs/phone-start.md) on iOS or Android.
Sign in with the same provider and account as on your computer. Keep the
computer awake, shared and running Elevenex. You can also
[try the phone workspace without an account](docs/phone-start.md#try-it-without-an-account).

## Conversations

Agents are a core part of the workspace instead of a raw terminal bolted onto the side. Elevenex uses the agents you have installed, with their own sign-ins.

- Follow long-running work with a readable conversation view, live status, and clear summaries of what the agent is doing.
- Queue, edit and steer prompts. A prompt whose delivery is not certain is never sent twice.
- Inspect subagents, background work and what each turn changed from inside the same session.
- Let agents use Elevenex themselves over MCP: tasks, other sessions, terminals, the browser, and apps of the task.

## Browser Isolation

Elevenex also has a built-in browser surface for coding-adjacent flows that do not belong in a terminal or editor tab.

- Elevenex manages isolated browser views inside the app instead of punting everything to an external browser.
- Browser and cookie isolation are part of the design so multiple sessions and embedded tools can coexist without sharing the wrong auth state.

## Architecture

Elevenex is a pnpm monorepo with a Cargo workspace in it.

- `apps/renderer` owns the Angular workspace UI, routing, and view state.
- `apps/desktop` owns the Electron shell, the typed preload bridge, connections to local and remote engines, and OS integration.
- `apps/engine` is the engine: one native program, written in Rust, that owns projects, tasks, checkouts, conversations, terminals and task apps on each machine you work on. Start with [its architecture](apps/engine/ARCHITECTURE.md).
- `apps/browser-host` runs task browsers that no window shows. The engine starts it when it is needed.
- `packages/shared` defines serializable domain types and IPC contracts.

## Build From Source

### Prerequisites

- A supported Node.js version. See the [desktop setup guide](apps/desktop/README.md#run).
- `pnpm` for workspace installs and scripts.
- [Rust](https://rustup.rs), stable 1.95 or newer, and a C compiler for the bundled SQLite.
- Git 2.25 or newer on every machine you work on; see [Git compatibility](docs/git-compatibility.md).
- At least one agent on your `PATH`, for example `claude` or `codex`.

### Install

From the repository root:

```bash
pnpm install
```

### Run In Development

Start Electron, the Angular dev server, and the engine of this checkout from
the repository root.

```bash
pnpm desktop:dev
```

To work on individual renderer components, start the component preview and
open `http://127.0.0.1:4310`.

```bash
pnpm desktop:preview
```

See [phone commands](docs/phone.md#try-it-locally) for the Angular preview,
native builds and disposable trials. [Optional HTTPS browser pairing](docs/phone-host.md)
is a separate way to use the workspace in a web browser.

### Build And Package

Build and package the desktop from the repository root.

```bash
pnpm desktop:build
pnpm desktop:package
```

For platform targets and signing, see the [desktop setup guide](apps/desktop/README.md).

## Remote Servers

Elevenex brings the same Rust engine to servers over SSH or Elevenex Connect.
For host requirements and how updates work, see the
[remote development guide](apps/desktop/REMOTE_DEVELOPMENT.md).

## Data

The engine keeps its state in one SQLite database on the machine it runs on; see [data locations](apps/desktop/README.md#data-locations). The schema is in `apps/engine/crates/store/schema/` and is applied when the engine starts. A released migration never changes: add the next one in `crates/store/src/migrate.rs`.

On first start, the engine can import projects, tasks and conversations from
an earlier `elevenex.db` into `engine.db`. The [importer](apps/engine/crates/import)
reads the earlier database directly and leaves it intact. Close the earlier
version before starting the engine on the same data.

## Project Status

Elevenex is active and evolving. The core workspace model, conversations, editor, terminals, browser, and local persistence are all present in the repo today.

Some surfaces are still getting polished.

## License

This repository is currently source-available under `CC-BY-NC-4.0`.

That means the code is public and readable, but it is not currently licensed as OSI open source. If you are evaluating the project, check the [LICENSE](./LICENSE) file directly before reuse or redistribution.
