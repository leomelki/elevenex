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

### Inbox checkouts

Managed work needs Git 2.37 or newer for command-scoped isolation, including the
Boolean file-monitor setting. An Inbox writer gets a new branch and a fresh
checkout. It cannot inherit ignored files from the ordinary checkout pool or
override the repository's checkout limit. A new goal starts at a locally
available base. A delegated writer starts at the parent's committed HEAD.
Uncommitted edits stay in the original checkout. Neither operation refreshes
the remote.

Managed Git commands disable transports, lazy fetching, hooks, file monitors,
system and global Git configuration and system attributes for that invocation.
Repository-local filter programs, configured hooks and configuration includes
make unattended setup or capture unavailable. Use an ordinary task if these
programs are required. No settings are written to the user's repository.
Managed capture and comparison use separate scan and object-reader state so
ordinary filters and credentials cannot cross that boundary.

A result names its task's starting commit and a frozen tree. The engine packs
the changed objects, including staged files and changed directory trees, in
private application data under `inbox-candidates/<task>/<tree>`. No candidate
refs, Git settings or packs are installed in the user's repository. This data
survives an engine restart and the ordinary three-day review cache expiry.
Each task retains up to eight distinct captures, oldest first on eviction.
Each pack can contain up to 32,768 Git objects and 16 MiB of compressed data,
plus its index. One temporary capture per task is removed on completion or
reconciled on the next capture or close after an interruption. Checking a
user's acceptance compares the current tree without retaining a new version
or evicting an earlier submission.

Oversized or incomplete captures fail explicitly. Inspection of an expired
version reports that it is unavailable and never substitutes today's working
files. Closing a task waits for readers, clears its private versions and only
then releases the checkout. If cleanup fails, the task stays out of the pool
and reports the failure. Setup interrupted before an owner was registered
keeps its files and waits for an explicit retry as an ordinary task.

## Busy repositories

For a watched task, the checkout fingerprint covers its own HEAD, index and
unfinished operation. File and configuration notifications invalidate the local
summary. A change to the tracking ref alone refreshes the ahead and behind
counts without scanning files. Unwatched checkouts and safety checks still
read the checkout directly. On large Unix checkouts, status can reuse an
engine-owned index copy once the real index is stable. If the copy cannot be
prepared, status reads the real index without taking optional locks.

The provisional review list and the exact snapshot use the same local scan.
If HEAD moves while Git writes the tree, the engine scans again. Reviews and
turn snapshots skip upstream counting. The task summary can count local edits
and upstream commits concurrently and reuses the file metadata for its
revision. Comparing the last commit needs no checkout scan. Only the branch
comparison depends on the configured base, so a busy base does not invalidate
local reviews or commit previews.

When a large review takes time, the first page can show filenames while the
snapshot is still running. Its `settling` and `uncounted` fields distinguish
pending counts from zero changes. The desktop asks for exact counts against
that same revision. Opening another page or filtering a commit preview
cannot change the order of the selection. A review can list up to 20,000
changed files, independently of how many files the repository tracks.

Git 2.36 and later can buffer [object requests](https://git-scm.com/docs/git-cat-file)
and answer a batch at a time. Older Git uses the streaming batch protocol.
Both read and write concurrently so a small pipe cannot stall a large batch.
The engine shares measurements by blob pair and limits how much file content
each comparison batch can hold.

The engine logs a `slow Git read` warning when a Git read through the command
limiter takes at least ten seconds. `queue_ms` measures time waiting for a slot
and `run_ms` measures time after admission. The warning records a fixed
command label and omits repository paths, arguments, ref names and output.
The [client deadlines](backend-client-architecture.md) give the 120-second
Git status deadline time to report its own error.

Worktrees share in-flight history walks and bounded results. Counts apply to
one pair of commits and one shallow boundary. If the local branch was already
behind, a short single-parent chain back to the old upstream can only add to
the behind count. This shortcut skips shallow clones and grafted histories.
For larger updates Git can compare the two upstream tips when the local
commit was already contained in the old one. A rewrite or a merge that could
include local work requires a fresh comparison.

Branch searches reuse the worktree list across the local and remote pages.
Packed and reftable lookups decode object IDs on demand. A linked worktree's
reftable identifies its HEAD separately from the shared branch tips.
File-backed reflogs are read backwards in blocks. Checkout history stops at
the requested commit, 1,000 moves or 4 MiB, whichever comes first. If the
start is beyond those limits the engine treats that history as unavailable.

## Diagnosing a slow checkout

Start with the command label and the two timings in the engine's `slow Git read`
warning. A long queue means other reads occupied the available slots. For a
long run, compare the same checkout on the machine that hosts the engine.

- For `status`, compare a first scan with repeated scans. Git's
  [untracked cache and filesystem monitor](https://git-scm.com/docs/git-status#_untracked_files_and_performance)
  need time to warm up. Omitting untracked files would hide new work, so the
  engine always includes them.
- For `rev-list` or `merge-base`, check the repository's existing
  [commit graph maintenance](https://git-scm.com/docs/git-maintenance).
  Count the initial walk separately from updates after a fetch.
- For `cat-file`, compare the cost of the first file with subsequent files.
  A [partial clone](https://git-scm.com/docs/partial-clone) may need to
  download objects before Git can return them.

The engine leaves [sparse checkout and sparse index](https://git-scm.com/docs/git-sparse-checkout)
choices to the repository owner. They affect which files are present and
which other tools can use the checkout.

## Checking it

```sh
cd apps/engine
cargo test -p git -p work -p review
cargo test -p git --release --test large -- --ignored --nocapture
cargo test -p review --release --test bench -- --ignored --nocapture
cargo test -p work --release moving_upstream -- --ignored --nocapture
```

The tests use real repositories and the Git on the `PATH`. Run them with an old release
as well when you add or change a command: put the folder of that Git first on the `PATH`.
Measure a new default on a disposable repository, with several worktrees and with agents
working in them at the same time.
