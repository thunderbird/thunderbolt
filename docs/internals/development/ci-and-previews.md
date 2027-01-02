# CI and Preview Environments

## What runs on a pull request

| Workflow                  | Trigger                                                            | Failure mode             | Reproduce locally               |
| ------------------------- | ------------------------------------------------------------------ | ------------------------ | ------------------------------- |
| `ci.yml`                  | PR (any base branch) + push to `main`                              | Red check                | See the job table below         |
| `e2e.yml`                 | PR (path-gated) + push to `main`                                   | Red check                | `bun run e2e`                   |
| `security.yml`            | PR + push to `main`                                                | Red check                | n/a                             |
| `codeql.yml`              | PR + push to `main` (all but JS/TS path-gated) + weekly            | Code scanning alerts     | n/a                             |
| `lint-pr-title.yml`       | PR opened / edited / synchronized                                  | Red check                | n/a                             |
| `pr-metrics.yml`          | PR                                                                 | Advisory comment         | `bun run build && bun run size` |
| `thunder-deep-review.yml` | PR, same-repo, non-draft, non-Dependabot                           | Advisory comment         | n/a                             |
| `preview-deploy.yml`      | PR against `main` touching a preview input (+ `workflow_dispatch`) | No preview comment       | n/a                             |
| `preview-destroy.yml`     | PR closed (+ `workflow_dispatch`)                                  | Cleanup cron picks it up | n/a                             |

Every workflow that runs on `pull_request`, apart from `lint-pr-title.yml` and the close-time cleanup, skips while the PR is a draft: its jobs carry `if: github.event_name != 'pull_request' || !github.event.pull_request.draft` (in `preview-deploy.yml`, `publish` checks it), and its trigger lists `ready_for_review` so marking the PR ready starts the run. Push, schedule and manual runs are unaffected. A new PR workflow needs both. Greptile is a GitHub app, not a workflow, so this does not cover it.

The version bump a release pushes to `main` (`chore: bump version to …`) changes only version strings and `CHANGELOG.md`. `ci.yml` (all but `main-metrics`), `e2e.yml`, `security.yml` and `demo-videos.yml` skip anything the release app (`thunderbolt-release-bot[bot]`) pushes, which leaves the runners to the release. A bump someone pushes by hand runs them all. The tagged commit has no results of its own from them, so read its parent's, or the next commit's if a newer push cancelled that run.

Also part of the same machinery:

| Workflow                      | Trigger                                                           |
| ----------------------------- | ----------------------------------------------------------------- |
| `preview-cleanup.yml`         | Hourly cron                                                       |
| `previews-shared-deploy.yml`  | Manual, plus Mondays 07:00 UTC                                    |
| `nightly-images.yml`          | 05:00 UTC                                                         |
| `ghcr-cleanup.yml`            | Daily 06:30 UTC (+ manual dry run)                                |
| `nightly-keycloak.yml`        | 05:30 UTC, plus PRs touching `e2e/keycloak/`; gates nothing       |
| `images-publish.yml`          | Push to `main` under a path filter, or called by `preview-deploy` |
| `image-scan.yml`              | After `images-publish` or `nightly-images` succeeds, plus manual  |
| `evals.yml`, `test-build.yml` | Manual only                                                       |

`codeql.yml` is CodeQL's advanced setup, so the repository's CodeQL setting must stay on Advanced
(default setup and this workflow cannot both upload). It scans JavaScript/TypeScript on every PR and
push to `main`. Actions, Python, Rust and Swift each run only when their files change (the filters in
the `changes` job), and the Monday schedule scans all five. So the CodeQL check on a PR usually warns
that configurations such as `/language:rust` were "not found": those languages had nothing to scan. A new
alert in a scanned one still fails the check when it is as severe as the repository's setting asks.

`image-scan.yml` runs Trivy over the six published `:latest` images and reports HIGH and CRITICAL
findings that have a fix to code scanning, one category per image and architecture. One job scans them all.
Findings never fail it. A scan that cannot run does, after the other reports are uploaded, and its error names
the image. It covers what Dependabot's security alerts can't see: the packages inside container images.

Release workflows: [RELEASE.md](../../../RELEASE.md).

## The `ci.yml` jobs

| Job              | Runs when                                                                                                                                   | What it does                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `typescript`     | Always                                                                                                                                      | `tsc --noEmit`, `bun run lint`, `bun run license:check`, `bun run test:ci`                              |
| `office`         | `src/office/**`, the files its suites load eagerly, the build and test config; every push                                                   | `bun run test:office:ci`: the Office script suites, apart from `test:ci`                                |
| `main-metrics`   | Push to `main` only                                                                                                                         | Source-map build and PostHog upload, then the `pr-metrics.yml` coverage/size baseline                   |
| `backend-checks` | Always                                                                                                                                      | Backend type-check, lint, WS suite, `./server` smoke (OTEL off and on)                                  |
| `backend-tests`  | Always                                                                                                                                      | The backend suite: once on PRs (plus changed files 5x), five parallel randomized runs on push to `main` |
| `small-checks`   | `deploy/pulumi/**`, `deploy/k8s/**`, `miniapps/**`, or `ci.yml`                                                                             | Pulumi type-check and tests, `helm lint` + `helm unittest`, miniapps lint/types/tests                   |
| `localization`   | `src/**`, `shared/**`, i18n/build config, `backend/src/emails/**`, `bun.lock`                                                               | `bun run i18n:check`, a catalog-compiling build, the macro tripwire                                     |
| `agent-core`     | `shared/agent-core/**`, `shared/reasoning-effort*.ts`, browser-check/Chrome scripts, `vite.config.ts`, `package.json`, `bun.lock`, `ci.yml` | `bun run test:agent-core:5x` plus the Chromium/WebKit browser check                                     |
| `cli`            | `cli/**`, `shared/agent-core/**` and the shared contracts the CLI imports                                                                   | CLI type-check, tests (5x), build, and an artifact smoke test                                           |
| `wasm-artifact`  | `src/acp/iroh/pkg/**`, crate inputs, source-manifest tests, or `ci.yml`                                                                     | Staleness gate, source-manifest tests, `SOURCES.txt` and `CHECKSUMS.txt` verification                   |
| `rust`           | `src-tauri/**` Rust sources/manifests or `crates/**`                                                                                        | The RUSTSEC tripwire, then `cargo build`/`clippy -D warnings`/`test`                                    |
| `qa-tests`       | `.github/qa/**` and what the QA scripts import                                                                                              | The QA suite: once on PRs (plus changed files 5x), five parallel randomized runs on push to `main`      |
| `qa-checks`      | Same paths as `qa-tests`                                                                                                                    | QA type check, the layout probe, and starting the QA stack as another user                              |

On a release's version bump only `main-metrics` runs (see above). Only `typescript`, `backend-checks` and `backend-tests` run on every PR; `main-metrics` never runs on one, and the rest are gated by `detect-changes`
(`dorny/paths-filter`), so **"CI passed" can mean "your job never ran"**. `agent-core` runs
on `macos-latest`: WebKit's Linux build lacks the OPFS storage API.
Inside the `rust` job, the build, lint and tests of `crates/thunderbolt-acp-client` run only when `crates/**`
or `ci.yml` changed.

In `typescript`, the type check and the lint are background steps beside the tests, so an error in either no longer
stops the job early. The performance harness is one too, but it starts after `test:ci`. The last step waits for all
three and fails the job if one failed.

`license:check` verifies the license notices: the MPL header on community source and the UNLICENSED
header in `admin/`.

### Not in CI: Prettier

Prettier runs only in the `husky` pre-commit hook via
[`.lintstagedrc.json`](../../../.lintstagedrc.json) (`make format`), so `--no-verify` can land
unformatted code. `bun run check` runs the full local set (type-check, lint, format-check,
license-check).

## Test jobs repeat runs to catch flakes

| Suite        | CI command                                                                   | Per-test timeout in CI         |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------ |
| Frontend     | `bun run test:ci` (`RERUN_EACH` = 1 on PRs, 5 on `main`)                     | Disabled (`--timeout 3600000`) |
| Docker       | `bun run test:docker` (same)                                                 | Disabled (`--timeout 3600000`) |
| Office       | `bun run test:office:ci` (same)                                              | Disabled (`--timeout 3600000`) |
| Backend      | `bun test … --randomize` once; on `main`, 5 parallel runs in `backend-tests` | Disabled (`--timeout 3600000`) |
| `agent-core` | `bun run test:agent-core:5x`                                                 | 5s                             |
| CLI          | `cd cli && bun run test:5x`                                                  | 5s                             |
| QA scripts   | `bun run test:qa` once; on `main`, 5 parallel runs in `qa-tests`             | 5s                             |
| Backend WS   | `bun run test:backend:ws` (once, ≤5 attempts)                                | Disabled (`--timeout 3600000`) |

- On pull requests the frontend, Docker, Office, backend and QA suites run once, then
  `bun scripts/rerun-changed-tests.ts <frontend|docker|office|backend|qa>` re-runs only the test files the
  PR changed, 5x. A new flake almost always lives in a changed test, and running everything 5x
  was most of the critical path. Push to `main` still runs every suite 5x. The backend and QA suites do it as five
  parallel `backend-tests` and `qa-tests` runs, each a randomized pass over the whole suite on its own runner.
- `test:ci` runs the `src/` and `admin/` suites on four worker processes, and `test:office:ci` its three files on
  three (`--parallel=<n> --no-isolate`). Without `--no-isolate`, Bun reloads every module for each file, which is
  much slower. A worker shares modules between its files, as one process does, but takes the next file when it is
  free, so `--seed` does not repeat the order of the files.
- `bun run test` is not what CI runs: `--randomize` plus the 5x repeat catches
  order-dependent and one-in-fifty failures. Reproduce with the `:5x` script, except a failure in
  one of `main`'s `backend-tests` or `qa-tests` runs: each is a separate process with its own seed, which `bun test`
  prints at the end as `--seed=<n>`. For the backend, run that job's test command again with `--seed=<n>` added and
  `TEST_POSTGRES_URL` pointing at a Postgres, as the job's is: without it the Postgres suites skip,
  the run holds different tests and the seed no longer gives the job's order. The full command is in
  [backend/docs/testing.md](../../../backend/docs/testing.md). A `qa-tests` run works the same way:
  `QA_TEST_USER=qa-test bun run test:qa --seed=<n>`. Create that user first, as the job does; without
  it the tests that run as a second user skip.
- The disabled timeout (Bun's `--timeout 0` hangs async tests) leans on step and job caps:
  5 minutes per Backend WS attempt, 10 on the backend test step, 15 on `backend-checks` and each
  `backend-tests` run, and 30 on `typescript` and `office`. Local `test` and `test:backend` keep the
  5-second timeout.

### Why the WebSocket suite is excluded

`src/proxy/ws-e2e.test.ts`, `src/haystack/routes.test.ts` and `src/org/agent-ws.test.ts` run once, in a retry action
with up to five attempts: they wait on same-process WebSocket close and message events
that Bun drops or delays under load. Five consecutive non-zero attempts still red the
build.

## One Bun version everywhere

Every `setup-bun` step, every `oven/bun` image in `deploy/docker/` and
`scripts/thunderbot/Dockerfile.dev`, and the `BUN_VERSION` of both services in
`deploy/render/public-agent.yaml` pin Bun 1.4.4. Bump them together, along with `BUN_VERSION`
on the production backend, which is set in the Render dashboard. A `setup-bun` step without
`bun-version` reads `packageManager`, then `engines.bun`, from `package.json`, and installs the
latest release when neither is set; the root `package.json` sets neither. A Render service without
`BUN_VERSION` reads a `.bun-version` file at the repo root, then falls back to Render's default
Bun for the date it was created.

Most jobs run a plain `bun install --frozen-lockfile` with no dependency cache: the root install takes
about 8 s on Linux, and restoring its 584 MB cache took about 18 s. Measure both before adding one back.

## Gates that surprise people

**Stale wasm artifact.** The iroh ACP client ships prebuilt at `src/acp/iroh/pkg` so the
web build needs no wasm toolchain. Crate input changes must include a regenerated
`pkg/`; CI compares `SOURCES.txt` with current input paths and hashes, then checks the
package files against `CHECKSUMS.txt`. These checks detect divergence; they are not
signed attestations that compilation occurred. Input discovery includes untracked
and ignored files under the crate's `src/` and `.cargo/`, so remove unrelated editor
or OS files there before rebuilding. Rebuild with
`crates/thunderbolt-acp-client/build.sh`; see the [crate README](../../../crates/thunderbolt-acp-client/README.md)
for the build inputs, toolchain and `--verify` reproduction procedure.

**Untransformed Lingui macros.** A macro that escapes the Babel transform renders literal
`<Trans>` instead of failing the build, so the `localization` job greps the bundle for the
stub's error text ("outside the context of compilation"). It fails if `dist/assets` is
missing (a moved `outDir` would make it a silent pass), and runs `bun run i18n:check` over
the frontend and backend email catalogs ([AGENTS.md](../../../AGENTS.md)).

**The glib unsoundness tripwire.** [RUSTSEC-2024-0429](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
remains unpatched in the Linux application's `glib 0.18.5`. Risk acceptance rests
on a source scan finding no references to `VariantStrIter` or its public producer
`Variant::array_iter_str()` outside glib. Iterating it can cause undefined behavior;
a passing scan or native smoke does not prove the vulnerable code is absent from
the executable.

The `rust` job runs `scripts/check-glib-variantstriter.sh` for x86_64 and aarch64.
It checks that the excluded crate is exactly one upstream `glib 0.18.5`, then
scans every package directory reported by Cargo, including registry, Git and path
sources and first-party build scripts. Missing sources or metadata failures fail
the job. Guard and workflow changes trigger the job, which also runs negative
fixtures. Comments count as references. Generated references and `include!` paths
outside package directories still need manual review.

The fixed release line starts at glib 0.20, but the current GTK/WebKit/Tauri
consumers require glib 0.18. A direct update fails dependency resolution.
Upstream's [0.18 backport proposal](https://github.com/gtk-rs/gtk-rs-core/pull/2009)
was closed without merging. A local backport of the
[two-line upstream fix](https://github.com/gtk-rs/gtk-rs-core/commit/b5a4071e439bef2b5eea76c3aa25e5ae84839e34)
would repair this defect, but would make us maintain a vendored EOL crate; this
change does not take on that maintenance.

A coordinated GTK3 upgrade is also possible in principle:
[gtk3-rs 0.19](https://github.com/gtk-rs/gtk3-rs/releases/tag/0.19.0) uses glib 0.22,
but its consumers must migrate together. GTK4 is not required solely to fix this
advisory, and Tauri 3 alone does not select GTK4: its
[runtime documentation](https://v3.tauri.app/develop/webview-runtime/#gtk-version)
distinguishes Wry/GTK3 from CEF/GTK4. Re-audit the exemption when changing glib,
its source, code generation or the runtime stack. A compatible fixed graph or
reviewed backport must pass optimized iterator tests and native Linux validation
before this advisory can be reported as fixed.

**Shared CLI dependency skew.** `cli/` has its own lockfile but imports `shared/agent-core`,
which resolves from the repo root. The `cli` job asserts `@earendil-works/pi-ai` and
`openai` match across both trees.

**CI's own scripts are unit-tested by the frontend suite.**
`.github/scripts/post-pr-metrics.test.js`, `post-eval-results.test.ts` and
`review-orchestrator.test.mjs` are listed in the `test` and `test:ci` scripts, so editing a
CI script can break `bun run test`.

**PR titles.** `lint-pr-title.yml` accepts the legacy `THU-123: …` form or Conventional
Commits (`feat`, `fix`, `chore`, `docs`, `refactor`, `perf`, `test`, `ci`, `build`,
`style`); scopes are optional.

**Semgrep.** Diff-aware against the base SHA on PRs, full scan on pushes to `main`; any
report uploads as SARIF. The PR comment is skipped on fork PRs (read-only token, the
comments API would 403), and the whole job is skipped for Dependabot.

**Previews are path-gated.** `preview-deploy.yml` runs only when a PR changes what the
preview images or stack are built from: the Dockerfiles and the sources they copy in,
`deploy/pulumi/`, the preview, image and stack workflows, and the preview smoke spec. Test
files never count. The
filter looks at the whole PR diff, not the latest push, so once a PR touches an input every
later push redeploys. GitHub only checks the first 300 changed files, so a larger PR whose
inputs fall outside them gets no preview. Dispatch `preview-deploy.yml` with the PR number
to force a preview.

**e2e is path-gated on PRs.** `e2e.yml` skips pull requests that only touch `docs/`, `web/`,
Markdown, the Helm chart, the Pulumi stacks, Tauri Rust sources, `cli/`, `crates/`, `.agents/`,
`.claude/`, `scripts/thunderbot/`, `scripts/delta/`, unit tests outside `e2e/` (`*.test.ts`,
`*.test.tsx`), Storybook stories, or `.github/` other than `e2e.yml` itself. Push to `main` is not gated, so a
wrongly excluded path still reds there.

**e2e sharding.** Three Playwright shards each upload a blob report (Playwright splits by test
count, and two shards left the first one carrying most of the slow `consumer` specs); `e2e-report` merges
them into one HTML artifact (14-day retention) on `main`, and on a pull request only when a shard fails
or times out. For a green pull request, build it from the blob reports, kept for 7 days:
`gh run download <run-id> -p 'blob-report-*' -D blobs && mkdir all-blobs && mv blobs/*/*.zip all-blobs/ && bunx playwright merge-reports --reporter html all-blobs`.
Failure screenshots upload per shard; a
shard failure does not cancel its sibling. Each shard builds the four frontend variants
into `dist-e2e/` and serves them with `vite preview`, which is what lets it run 3 browser
workers (see [Testing](testing.md#what-the-config-spins-up)).

## The two bots that comment

### `pr-metrics.yml`

Posts one updating comment: changed lines (excluding tests, migrations and lockfiles),
gzipped bundle size and test coverage.

- The bundle number is the **entry chunk only**: both `size-limit` entries in
  `package.json` are measured, but the workflow reads `.[0].size`, the JS entry chunk
  (FCP). Reproduce with `bun run build && bun run size`.
- Nothing is enforced: neither entry declares a `limit`, so the mechanism is the comment's
  delta colouring (red above +50 KB, yellow above +10 KB) on the entry chunk that
  [AGENTS.md's code-splitting rules](../../../AGENTS.md) protect.
- Coverage counts the `src/` suites without the three Office script suites, which the `office` job runs.
- The baseline is a cache entry written on every push to `main` (`pr-metrics-v2-main-<sha>`) by
  `ci.yml`'s `main-metrics` job. Both sides get the coverage from
  [`scripts/workflows/coverage-total.sh`](../../../scripts/workflows/coverage-total.sh), which gives `N/A` when a test
  worker crashed, because the total would be wrong. A `pr-metrics-v2-main-` prefix fallback compares a base commit with no entry
  against an earlier `main` build. When you change its test command, raise the version in the key in both
  workflows: PRs then show "no baseline yet" until `main` saves one, instead of a false delta.

### Local branch metrics

`bun run delta` compares the working tree, including uncommitted files, with the merge-base
of `HEAD` and `origin/main` (falling back to local `main`). Use `--base <ref>` to choose a
different base and `--only lines,bundle,coverage,licenses` to select groups. Use `--json` for
a single JSON report on stdout. Diagnostics are written to stderr.

| Group      | Measurement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lines`    | Informational additions and deletions with the same exclusions as the PR Metrics workflow. Untracked files count as if staged, with rename detection, so a moved file is not an addition and a deletion. The comparison stages into a throwaway copy of your index (so a file staged with `git add -f` stays in) with its own object directory, and runs with hooks, fsmonitor and split index off; your index, stash, branches and hooks are never touched.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `bundle`   | Gzip bytes for the JS entry, all JS files in the build output (including the PowerSync worker outside `assets/`; symlinks are skipped) and each changed chunk name. Supply `--head-dist <dir>` and `--base-dist <dir>`, or use `--build` to build any missing side. `--build` builds the merge-base every time, in a temporary worktree; to reuse a base build, keep its `dist` and pass it as `--base-dist`. Chunks that share a hash-stripped name cannot be told apart, because the build emits no manifest: the name is `regressed` when even pairing the sizes in order (an unmatched chunk against 0) grows one past the chunk budget, and otherwise `not_measured`, with its bytes in the total. Interrupting a base build stops it and removes only its own worktree and scratch directory.                                                                                                                                                                                                                                                                 |
| `coverage` | Coverage of added or edited executable frontend lines. Bun supplies LCOV unless you pass `--lcov <file>`. A supplied report must come from this checkout: relative paths are read as relative to `src/`, as `bun test --cwd=src` writes them, and absolute ones must lie inside the repository. If any record with line data points elsewhere or to a file that does not exist here, the row is `not_measured`. For files absent from LCOV, or present with branch data only, the script estimates executable lines from the source syntax and counts them as uncovered. `--no-tests` skips this check when no report is supplied.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `licenses` | Added package versions in changed root, backend and CLI locks, untracked locks included. A missing licence, a denied licence or a licence new to that workspace's installed baseline packages is a regression. Each lock is measured on its own: install the dependencies for each changed lock to measure it, or its workspace is reported `not_measured` without hiding a regression found elsewhere. Workspace packages are read from their manifest in the repository. Git, tarball, `file:` and `link:` packages are read from the installed package of the same name, which cannot be tied to the locked revision: such a package can make the row `regressed` but otherwise leaves it `not_measured`. A package that is not installed, such as a platform-specific optional package for another OS, is named in the note and leaves the row `not_measured`. When a kept package this platform can install cannot be read, a licence new to the workspace is `not_measured` rather than `regressed`, because the licences already in use are not fully known. |

Edit [`scripts/delta/budgets.json`](../../../scripts/delta/budgets.json) to change the
thresholds. Gzip growth may be up to 10 KiB for the entry and each chunk and 50 KiB total.
A decrease must exceed 256 bytes to register as an improvement, allowing for small changes
from hash references and minification. Changed-line coverage is informational: its minimum
is 0, so it never fails; raise `coverage.changedLinesMinimumPercent` to make it a gate. The
`licenses.allowed` list admits exact licence declarations that would otherwise be new.
The `licenses.denied` list takes precedence. The `licenses.lockfiles` list names the
lockfiles measured; the review workflow reads the same list.

The exit status is `0` with no regressions, `1` with any regression and `2` for invalid
arguments or a measurement error. Rows marked `not_measured` do not count as regressions. A row is `regressed` only on evidence; a part that could not be read leaves it `not_measured` with a note saying what.

### `thunder-deep-review.yml`

Runs the `thunder-deep-review` skill read-only and posts an inline review.

- Never approves, requests changes, or merges.
- Fails soft: an unrecoverable error logs and exits 0 without posting, since a missing
  review beats a duplicate or truncated one. A model step returning no structured output
  reds the job instead of recording a fake clean review.
- Hard-gated to same-repo, non-draft, non-Dependabot PRs: fork code must never run with
  the API key.
- Waits 60 seconds on the `review-debounce` environment's wait timer (before a runner is
  assigned, `deployment: false`) so rapid pushes cancel at zero model cost, sequences behind the
  external review bots, and skips findings they already reported.
- Escalates to a deeper fan-out at ≥600 changed lines, ≥40 files, or the `review:deep`
  label.
- All GitHub I/O is deterministic code in `.github/scripts/review-orchestrator.mjs`; the
  model step only emits structured findings.
- A separate `licenses` job runs first and hands the reviewer a licence report for the
  dependencies the PR adds (`bun run delta --only licenses`, see
  [Local branch metrics](#local-branch-metrics)). The model step has no shell and no installed
  packages, so it cannot read a licence itself. When none of the measured lockfiles
  changed it reports "unchanged" without installing or running anything. Otherwise it installs the PR's
  dependencies, so it has no secrets and a read-only token. It runs the base branch's copy of `scripts/delta`
  and its budgets, without the PR's `bunfig.toml` or `.env` files, so a PR cannot edit the
  rule or its budgets. The script still runs inside the PR's checkout, with dependencies
  from the PR's lockfile and imports resolved through the PR's `tsconfig`, so the report is
  best-effort evidence. A base without the script reports "not measured". The review job rebuilds the report into a fixed, bounded
  shape and treats it as untrusted data. A regression also shows as a warning annotation on
  the job, because a lockfile-only PR skips the model review. The review waits for this
  job, which adds its run time before the debounce; both jobs share one concurrency group,
  so a new push still cancels the previous review at once. A failed or missing report
  becomes "not measured" and never blocks the review.

## Where your PR gets deployed

A PR against `main` gets up to two previews, and they are not equivalent. The Pulumi one
only deploys for PRs that change a preview input ([Previews are path-gated](#gates-that-surprise-people)).

| Preview                 | URL                                                                                           | What it is                                                                                                    | Use it for                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Render (auto)           | `https://thunderbolt-pr-<n>.onrender.com`                                                     | The web app, deployed by Render                                                                               | Quick UI checks                                                                                                  |
| Pulumi stack on Fargate | `app-pr-<n>.preview.thunderbolt.io` (plus `api-pr-<n>`, `admin-pr-<n>`, `thunderbolt-pr-<n>`) | The PR's own backend, admin server, frontend and marketing services, with their own logical Postgres database | Sync, SSO, migrations and cross-device behaviour; use the [performance harness](performance.md) for measurements |

Fork PRs get the Pulumi preview only when a maintainer dispatches one (see
[Preview lifecycle](#preview-lifecycle)).

### Render preview

Configured in the Render dashboard, not in this repo. Two code paths know about it:

- `deploy/docker/backend-entrypoint.sh` appends `RENDER_EXTERNAL_URL` to `CORS_ORIGINS`
  when `IS_PULL_REQUEST=true`.
- `isPrPreview()` in [src/lib/platform.ts](../../../src/lib/platform.ts) matches
  `thunderbolt-pr-<n>.onrender.com`, and
  [src/contexts/sign-in-modal-context.tsx](../../../src/contexts/sign-in-modal-context.tsx)
  bypasses the waitlist there. Test waitlist flows on the Pulumi stack instead.

Render also hosts the production `powersync` service, which does **not** auto-deploy:
after a sync-rule change merges and `images-publish.yml` publishes a new
`thunderbolt-powersync` image, roll it by hand, beta first (`beta-powersync`, then production)
([two-PR sequence](../architecture/powersync-account-devices.md)).

### Pulumi preview

Publishes the PR's images to GHCR under a `pr-<n>-<sha>` tag, deploys the `preview-pr-<n>`
stack, and comments six URLs (marketing, app, api, auth, powersync, admin). All but Keycloak's
are per-PR: [per-pr-stack.ts](../../../deploy/pulumi/src/per-pr-stack.ts) creates ALB host
rules and Cloudflare CNAMEs for those, while Keycloak belongs to the shared stack on
`*.shared.preview.thunderbolt.io`. The admin URL is the one place the admin server is public. Sign in to the shared Keycloak realm with
`demo@thunderbolt.io` / `demo`. Self-registration is turned off, and the preview smoke checks that Keycloak refuses it.

Preview image builds reuse layers from a per-image `:buildcache` tag in GHCR. Only the
nightly build writes it, after rebuilding every layer from scratch; previews only read it, so
a fork's build never feeds another build. Production builds (those that publish `:latest`:
push to `main`, nightly, plain dispatch) never use the cache, so every one of them picks up
base-image and package upgrades.

#### After changing the Keycloak realm file

Keycloak reads `deploy/config/keycloak-realm.json` only when it first creates the realm, so a
change to the file never reaches the shared preview realm, and redeploying `previews-shared`
does not help. Apply the same change by hand in the admin console at
`auth.shared.preview.thunderbolt.io/admin/` (master realm, user `admin`) once the PR that
changes the file is ready to merge, then rerun its preview smoke and merge. A same-repo PR's
automatic smoke runs that PR's own spec, so until the change is applied only the PR that adds an
assertion on the new setting fails. A preview dispatched by hand, a fork preview included, runs
the dispatched revision's spec instead, so its pass says nothing about the PR's new assertions.
Every PR shares this realm, though, so other open PRs see the new setting straight
away while still running `main`'s spec, which may assert the old one (for example the
"Registration not allowed" check in `e2e/preview-smoke.spec.ts`). Their smoke can fail until
they pick up the new `main`; rerun it after rebasing.

The password is the `keycloakAdminPassword` output of the `previews-shared` stack and needs
Pulumi Cloud access. Run this from `deploy/pulumi`. On macOS, this copies it without the
trailing newline the output ends with:

```sh
printf '%s' "$(pulumi stack output keycloakAdminPassword --show-secrets --stack previews-shared)" | pbcopy
```

Elsewhere, run the `pulumi stack output` part on its own and copy the value from the terminal.

## Preview lifecycle

### The shared stack must exist first

Per-PR stacks read the VPC, ALB, Postgres, Keycloak and PowerSync from the long-lived
`previews-shared` stack via a Pulumi `StackReference`, so **no per-PR deploy succeeds
without it**. Only `previews-shared-deploy.yml` creates or updates it; the weekly run
doubles as a drift check.

Each PR gets its own OIDC client in the shared Keycloak realm, so a PR needing different
realm config or different PowerSync sync rules must fall back to a monolithic deploy with
`shared_stack_name` empty ([SHARED.md](../../../deploy/pulumi/SHARED.md)).

### Fork previews: a maintainer dispatches them

A fork PR's `pull_request` run gets no secrets, so it deploys nothing. After reading the
change, a maintainer runs `preview-deploy.yml` with `workflow_dispatch` from `main`, the
PR's `pr_number`, and the `head_sha` they reviewed; the run fails if the PR has moved past
it. That commit goes into the images, but `main`'s workflow and Pulumi program deploy them,
so a fork can change image contents but never the infrastructure code. A new push to the
fork needs a new review and dispatch. A fork preview's backend gets no Exa, Tinfoil or
email key, but it still holds the model provider keys, its own database's URL and the
PowerSync signing secret every preview shares, so read the change as code that will run
with them. Same-repo PRs deploy automatically: only collaborators
with write access can push a branch here.

### Teardown: on close, hourly, and by hand

`preview-destroy.yml` fires when a same-repo PR closes. A fork PR's close event gets no
secrets, so the hourly cleanup removes a fork's stack instead. Every preview destroy, on close, hourly or by
hand, goes through `stack-deploy.yml`'s `destroy` job, which runs
`scripts/drop-preview-db.sh` before `pulumi destroy` because it needs the per-stack
secrets and backend task definition the stack owns; destroy runs even if the drop fails,
so a flaky drop cannot orphan an ALB and leak cost. A failed drop then fails the job, and
the databases, role and slot it left need dropping by hand. The hourly cleanup sends a failure
notification; on PR close the failure shows only in that run and in the PR's preview
comment, because `notify-on-failure.yml` alerts only for runs on `main`. One operation
runs on a stack at a time, and a newer queued operation replaces one still waiting, so a
close-time destroy superseded by the hourly cleanup says so in the preview comment and the
cleanup finishes the teardown. A PR that never had a preview gets no teardown
comment.

Pulumi does not remove the Postgres role and logical databases that the backend task's
`db-init` container creates per PR on the shared Postgres instance. Left behind, the app
database's `__drizzle_migrations` hashes leak into the next deploy of the same PR number and `drizzle-kit` fails once a migration has been
re-edited.

`preview-cleanup.yml` is the hourly safety net for a failed teardown, a PR closed out of
band, or an open PR idle beyond `max_age_days` (default 3).

- It enumerates only stacks matching `^preview-pr-[0-9]+$` in this Pulumi project, so it
  cannot reach a production stack.
- The **`preview:persist`** label keeps a stack alive past those rules, for a demo or QA
  environment pinned to a PR.
- `workflow_dispatch` takes a `dry_run` input that lists what would be destroyed.

Both accept a `pr_number` via `workflow_dispatch`, to redeploy after a failed run or force
a teardown.

### Image cleanup

`ghcr-cleanup.yml` runs daily on the six `thunderbolt-*` GHCR packages. It deletes `pr-*`
tags older than 14 days, except those of open PRs and of PRs labelled `preview:persist`,
then untagged images older than 90 days that no tagged image uses. Release, `latest` and
`buildcache` tags are never selected. Untagged images wait longer because an ECS service
pins the digest it deployed, so one not redeployed since its tag moved still needs that
image to replace its tasks. A `workflow_dispatch` is a dry run unless `dry_run` is
unticked. Deleting needs the repository to hold the Admin role under each package's
Manage Actions access.

## Scripts the pipeline depends on

| Script                                                  | Invoked by                                           | Notes                                                                           |
| ------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| `scripts/check-glib-variantstriter.sh`                  | `ci.yml` `rust` job                                  | RUSTSEC-2024-0429 tripwire; runs before the build because it is cheap           |
| `scripts/agent-core-browser-check.ts`                   | `bun run test:agent-core:browser` (`agent-core` job) | Chromium + WebKit check of the production agent chunk                           |
| `crates/thunderbolt-acp-client/build.sh`                | You, by hand                                         | Regenerates `src/acp/iroh/pkg`; `--verify` reproduces the checksums             |
| `crates/thunderbolt-acp-client/source-manifest.sh`      | `build.sh` and `ci.yml` `wasm-artifact` job          | Hashes current crate inputs for `SOURCES.txt`                                   |
| `crates/thunderbolt-acp-client/source-manifest.test.sh` | `ci.yml` `wasm-artifact` job                         | Tests source drift and build failures without a wasm toolchain                  |
| `scripts/drop-preview-db.sh`                            | `stack-deploy.yml` `destroy` job                     | Drops the per-PR databases and role before `pulumi destroy`; idempotent         |
| `.github/scripts/review-orchestrator.mjs`               | `thunder-deep-review.yml`                            | All GitHub I/O for the review bot; unit-tested by `bun run test`                |
| `.github/scripts/post-pr-metrics.cjs`                   | `pr-metrics.yml`                                     | Renders the metrics comment; unit-tested by `bun run test`                      |
| `.github/scripts/post-eval-results.ts`                  | `evals.yml`                                          | Unit-tested by `bun run test`                                                   |
| `.github/scripts/docs-audit-select.ts`                  | `docs-audit.yml`                                     | Picks the commits and docs for the weekly audit; tested by `bun run test`       |
| `.github/scripts/docs-audit-check-patch.ts`             | `docs-audit.yml` `publish` job                       | Refuses an audit patch that touches anything but docs; tested by `bun run test` |
| `scripts/lingui-macro-bun-shim.ts`                      | `--preload` on every `eval*` script                  | See below                                                                       |
| `scripts/prune-unreachable-deps.ts`                     | `deploy/docker/backend.Dockerfile`                   | Works around `--production` installing dev-only optional peers                  |

Bun has no Babel pass, so a Lingui macro imported under plain `bun run` resolves to a stub
that throws, and the eval CLIs reach UI modules transitively. Every `eval*` script in
`package.json` therefore runs as `bun --preload ./scripts/lingui-macro-bun-shim.ts …`,
which is how `evals.yml` invokes them. A new Bun entry point importing app code needs the
same preload; Bun tests get it from `src/testing-library.ts`.

## See also

- [Testing](testing.md): what each test command covers
- [backend/docs/testing.md](../../../backend/docs/testing.md): the backend suite and its
  CI-only differences
- [deploy/README.md §4](../../../deploy/README.md): deploy inputs, secrets, enterprise path
- [deploy/pulumi/SHARED.md](../../../deploy/pulumi/SHARED.md): shared/per-PR stack architecture
- [RELEASE.md](../../../RELEASE.md): release, version-bump and platform build workflows
