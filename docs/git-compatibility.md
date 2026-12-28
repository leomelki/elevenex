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

## Busy repositories

For a watched task, the checkout fingerprint covers its own HEAD, index and
unfinished operation. File and configuration notifications invalidate the local
summary. A change to the tracking ref alone refreshes the ahead and behind
counts without scanning files. Unwatched checkouts and safety checks still
read the checkout directly.

The provisional review list and the exact snapshot use the same local scan.
If HEAD moves while Git writes the tree, the engine scans again. Reviews and
turn snapshots skip upstream counting. The task summary can count local edits
and upstream commits concurrently. Comparing the last commit needs no
checkout scan.

The engine logs a `slow Git read` warning when a Git read through the command
limiter takes at least ten seconds. `queue_ms` measures time waiting for a slot
and `run_ms` measures time after admission. The warning records a fixed
command label and omits repository paths, arguments, ref names and output.
The [client deadlines](backend-client-architecture.md) give the 120-second
Git status deadline time to report its own error.

Worktrees share in-flight history walks and bounded results. Counts apply to
one pair of commits and one shallow boundary. When the local commit was
already contained in the previous upstream, Git can compare the old and new
upstream tips. The engine adds the new commits only if that walk confirms a
fast-forward. Local divergence or a rewritten upstream requires a fresh
comparison.

Branch searches reuse the worktree list across the local and remote pages.
Packed and reftable lookups decode object IDs on demand. A linked worktree's
reftable identifies its HEAD separately from the shared branch tips.
File-backed reflogs are read backwards in blocks. Checkout history stops at
the requested commit, 1,000 moves or 4 MiB, whichever comes first. If the
start is beyond those limits the engine treats that history as unavailable.

## Checking it

```sh
cd apps/engine
cargo test -p git -p work -p review
cargo test -p git --release --test large -- --ignored --nocapture
cargo test -p work --release moving_upstream -- --ignored --nocapture
```

The tests use real repositories and the Git on the `PATH`. Run them with an old release
as well when you add or change a command: put the folder of that Git first on the `PATH`.
Measure a new default on a disposable repository, with several worktrees and with agents
working in them at the same time.
