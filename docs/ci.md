# Pull request checks

[PR checks](../.github/workflows/pr-checks.yml) runs on pull requests, including
documentation changes. **Required PR checks** is the stable check for branch
protection. It requires a successful plan, success for each selected job and a
skip for each unselected job. A failed, cancelled or unexpectedly skipped job
cannot record success. New pushes supersede older runs of the same PR.

| Inputs | Work |
| --- | --- |
| Every PR | Plan, Bash syntax and CI script tests |
| Workflows and composite actions | YAML parsing, runner choices, job and step conditions |
| Desktop, renderer, shared contracts and their tests | Workflow tests, lint and `pnpm desktop:test` under Xvfb, including the phone specs |
| Engine sources and cross-language contract fixtures | Locked workspace engine tests on Linux |
| Production phone web assets, Connect, mobile controller and related engine or trial code | Disposable Connect smoke under Xvfb with local Electron and a loopback relay |
| Android instrumentation or policy tests | Gradle checks, debug and release lint, instrumentation compilation |
| Production Android, mobile Rust dependencies, phone bundle inputs or native build logic | Native script tests, Android checks and a [verified debug APK](phone-build.md#pull-request-apks) |
| macOS desktop helper | Native helper tests on macOS |

The full desktop installer matrix and Windows engine tests remain in the manual
**Desktop CI** workflow, including its optional server builds. Signed previews
and releases keep their separate authorization and packaging workflows. PR
checks do not build iOS, sign releases, request secrets or publish packages.

## Selection and reuse

[The planner](../.github/scripts/pr-checks.cjs) compares the event's base SHA
with the exact merge commit being tested. A depth-two checkout includes both
parents. A NUL-delimited raw Git diff includes modes, object IDs and both sides
of moves as separate paths. Missing commits or an incomplete diff fail the plan.
There is no event path filter or changed-file API limit.

Each check has a SHA-256 digest of its inputs in that diff and the base SHA.
Only a successful aggregate saves those digests. The next trusted run restores
them from an Actions cache scoped to the PR and base. A miss reruns all affected
work. A follow-up changing only tests or documentation can reuse unchanged
production results. A changed base invalidates reuse. The original run retains
its APK for seven days. A run that reuses the result has no new APK.

Update `affected()` and its fixtures when moving code between features, adding a
mobile Cargo dependency, changing shared phone imports or changing build inputs.
The renderer shares code outside the phone directory. The design tokens and
the browser's embedded Markdown guide are also build inputs.

## Runners and caches

Use the [local runner setup](local-actions-runners.md) with a private tool cache
per slot. Same-repository PRs require `BUILD_RUNNER_LABEL` for x64 Linux and
`MACOS_BUILD_RUNNER_LABEL` for the desktop helper. The Linux runner also needs
`unzip`, disk space for the SDK and NDK, and access to the official tool and
dependency hosts. Use runners already authorized for the Android SDK terms.
No step accepts licenses. Forks use GitHub-hosted runners and never read or write
the trusted result cache. Keep outside-contributor workflow approval enabled
and review workflow changes before approving a run on this public repository.

Desktop checks can occupy one Linux slot while engine and phone work share
the other. Connect builds the web entry once before Cargo embeds it. An APK
without Connect builds that entry directly. The checkout is cleaned between
jobs. The engine runs up to three test programs with three test threads each.

When both Connect and the engine suite run, Connect compiles the workspace
once with the suite's feature set. The suite asks Cargo for the same binaries
and reuses them. On a Connect-only run, Cargo selects just the mobile library
test and the server API test. Android compilation starts after host tests.

The runner retains pnpm and Cargo downloads, a Cargo target for PR builds,
Android tools and Gradle caches in its tool cache. The debug keystore lives in
runner temporary storage. Only the verified APK is uploaded.

## Local trial

From the repository root with the desktop dependencies installed, use two
local commit IDs for the base and proposed merge. These commands do not call
GitHub.

```sh
node .github/scripts/pr-checks.cjs "$(git rev-parse HEAD^)" "$(git rev-parse HEAD)"
node --test .github/scripts/*.test.cjs .github/scripts/pr-workflow.test.mjs scripts/phone-native.test.mjs
```

For offline Android validation see [phone builds](phone-build.md#pull-request-apks).
For the Connect smoke use the [isolated trial](phone-trial.md#connect-through-the-mobile-controller).
