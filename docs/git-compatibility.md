# Git compatibility

The engine runs the Git that is installed on the machine it works on. For a server
that is the server's Git, not the desktop's. Everything is in `apps/engine/crates/git`;
other crates never start Git themselves.

## Versions

- Current, maintained releases come first, for correctness and for speed.
- Git 2.25 is the oldest one that tasks are meant to work on. Where an older Git needs
  another way, `Toolchain::since` chooses it, once per known version.
- What has no safe, reasonably small fallback calls `Toolchain::require`, which tells the
  person which version it needs and which one is there. Repositories with the `reftable`
  format need 2.45.
- The version is asked for once per engine. Do not probe again, and do not add a probe to
  something that runs often.

## What Git may see

`isolated` in `src/toolchain.rs` removes the variables that would point Git at another
repository or index, which an engine can inherit from a hook or an IDE. Credentials, SSH
settings, proxies and signing stay, and so does every configuration file: the engine never
changes the settings, the index format or the ref format of a repository, and starts no
maintenance or monitor. Git never waits for somebody to type.

Reads run with `GIT_OPTIONAL_LOCKS=0` and take no lock of ours. Changes take the turn of
their repository (`Exclusive`), shared by all of its worktrees.

HEAD and refs are read from the disk, because a process costs 20 to 40 ms on Windows.
Repositories with `reftable` are read through Git instead. Object ids may be SHA-256.

## Checking it

```sh
cd apps/engine
cargo test -p git
```

The tests use real repositories and the Git on the `PATH`. Run them with an old release
as well when you add or change a command: put the folder of that Git first on the `PATH`.
Measure a new default on a disposable repository, with several worktrees and with agents
working in them at the same time.
