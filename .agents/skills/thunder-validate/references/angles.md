# Runtime angles

Contents: when; baseline; environments; accessibility and layout; visual; upgrade; budget; verdicts; report.

## 1. When

Only when the user chose the app stage and the target is a new implementation (PR, ticket, branch), after
the matrix and the break stage. Read the diff once and decide each angle with its "applies when" rule below.
An angle the change cannot affect is `not measured (not affected)` with the excluding rule, and no run.
Out of scope: static review (`thunder-deep-review`); bundle size (`bun run delta`, in the code stage);
timing, CPU and memory (`thunder-performance`: the stack here serves Vite dev); GPU and frame rate
(nobody measures them: `not measured`); E2EE attacks (`thunder-red-team`).

## 2. Baseline

Build the baseline once, and only when a selected angle needs a comparison. It is the run's one
baseline (stages.md §4): a snapshot of the merge-base with `origin/main`
(`git merge-base origin/main <target>`), extracted and installed as in
evidence.md's before/after rules, with its own stack and ports, recorded in the cleanup ledger, exactly
like break.md §5. Both run with the same platform, device, viewport, theme, locale, flags, auth mode and
fixture data, one driver per window or device.

## 3. Environments

Applies when the diff touches mode-dependent code: `src/lib/auth-mode.ts`, `src/lib/provider-mode.ts`,
`src/api/config-store.ts`, `src/lib/http.ts`, `src/stores/local-settings-store.ts`, `backend/src/auth/`,
`src/components/onboarding/`, `src/components/sign-in/`, sync or providers, or code that calls
`isSsoMode`, `usesLocalProviders`, `hasServerAuthentication` or reads `cloudUrl`, `localMode`,
`AUTH_MODE` or `VITE_AUTH_MODE`. Then run the scoped journeys in every mode where they are reachable:

- **Cloud:** the consumer stack from stack.md (`AUTH_MODE` defaults to `consumer`).
- **Standalone:** a fresh profile with no server. Start Vite with `VITE_THUNDERBOLT_CLOUD_URL` empty, or
  seed `localStorage['thunderbolt-local-settings']` with `cloudUrl: ''` and `localMode: true` before load
  (as `e2e/consumer-standalone-agents.spec.ts` does), or pick Local in onboarding. For the model, run
  `node <skill>/scripts/fake-openai-provider.mjs --port <port>` and add it as a custom loopback provider.
  Assert the journey makes no backend request (read `docs/internals/architecture/standalone-mode.md`).
- **Enterprise SSO:** `bunx playwright test --project=oidc` and `--project=saml` from the snapshot. That
  boots every `webServer` in `playwright.config.ts` (frontends 1421-1424, backends 8002-8005) and
  `e2e/global-setup.ts` starts the mock OIDC (9876) and SAML (9877) IdPs and the fake provider (9878).
  Ports are fixed and `reuseExistingServer` is true outside CI: run baseline and change one after the
  other and confirm every port is free first, or one run silently reuses the other's servers. For the
  scoped journey, put a scratch spec named `oidc-angle-<n>.spec.ts` or `saml-angle-<n>.spec.ts` in the
  snapshot's `e2e/` (never the checkout), starting with `loginViaOidc`/`loginViaSaml` from `e2e/helpers.ts`.
  These backends use PGlite, so sync under SSO needs Keycloak: `deploy/docker-compose.yml` in the snapshot
  (`deploy/README.md` §1, OIDC only, generated secret in the snapshot's `deploy/.env`). SAML with sync and
  native SSO have no local path: `not measured`, missing capability named.
- **Sandbox:** not a deployment mode in this repo; `not measured (undefined)` until someone defines it.

## 4. Accessibility and layout

Applies when the diff changes rendered UI: `.tsx`, `src/index.css`, `src/components/ui/`, copy or labels.
Reuse the weekly QA probe; add no tooling. On each affected screen, at the `desktop` (1280x800) and `phone`
(390x844) viewports from `.github/qa/platforms.json`, call `layoutProblems(page)` from `.github/qa/layout.ts`
(it injects axe-core and `.github/qa/layout-probe.js` and waits for confirmation). Fingerprint each problem
as `<kind> <target>`, the key the probe itself logs, and compare the sets: only in the change =
introduced, only in the baseline = fixed. Settle the screen identically on both sides (same data, same
open menu, keyboard state). Native targets: the probe runs only in a QA build from
`.github/qa/scripts/native.sh`; without one for both revisions, the native rows are `not measured`.
Optional, no tooling: Tab through each new control and confirm it is reachable, has visible focus and
works with Enter/Space. The probe covers names and geometry only; automated checks find a fraction of
real accessibility issues, so a clean run is `unchanged`, never an accessibility PASS.

## 5. Visual consistency

Applies when the diff changes rendered UI or styles. Screenshot each affected screen on baseline and
change with the same device, config, viewport, theme and data, animations settled (Playwright
`reducedMotion: 'reduce'`; `toHaveScreenshot` disables animations by default). Compare with a screenshot
diff, never by eye: Argent screenshot-diff on native, Playwright `toHaveScreenshot` on web (record on the
baseline with `--update-snapshots` and `snapshotPathTemplate` in scratch, then run the same spec on the
change). A difference alone is `changed`, not `regressed`. It is `regressed` only for a defect
visible on screen: clipping, overlap, text cut off, unreadable contrast, or a responsive step that breaks
below or above 768px (Tauri desktop keeps desktop sizing at any width). Source-level style rules (radius
tiers, hardcoded px) belong to the code stage. An intended difference that removes such a defect is
`improved`. Any other difference is `not measured (changed, needs a human look)`, with the pair.

## 6. Upgrade over existing data

Applies when the diff touches stored or synced shape or content: `shared/sync/powersync-schema.ts`,
`src/lib/data-migrations/`, `backend/drizzle/`, `shared/powersync-tables.ts`, the sync-rule configs,
`shared/e2ee-types.ts`, `src/stores/local-settings-store.ts`, `src/lib/reconcile-defaults.ts` or a
defaults file (`shared/defaults/models.ts`, `src/defaults/*.ts`). Steps:

1. With a disposable account on the baseline, create the data the change reads: rows it migrates,
   defaults it reconciles (edited and pristine), settings it renames, synced items on a second device.
2. Stop the baseline frontend and backend, keep the compose project (same volumes) and the profile.
3. Start the change on the same origin and port (IndexedDB, OPFS and localStorage are per origin), the
   same persistent browser profile (Playwright `launchPersistentContext(<scratch>/profile)`), the same
   backend port and `cloudUrl`, the same compose project, Postgres and PowerSync. Native: install the
   change over the baseline build (`adb install -r`, `xcrun simctl install`), never uninstall first.
4. The backend applies pending migrations on startup (`backend/src/db/client.ts`, unless
   `SKIP_MIGRATIONS=true`); confirm they completed. Client data migrations run at launch.
5. Assert the old data opens, edits, saves and syncs to the second device; reconciled defaults keep user
   edits and pick up the bumped ones. The shared database is now migrated: run this angle last, or on
   its own compose project.

## 7. Budget

About ten minutes per applicable angle, forty at most, excluding baseline build and stack bring-up. Stop
there; list the untried angles, screens, viewports and modes.

## 8. Verdicts

Every angle × environment/platform gets exactly one: `regressed`, `improved`, `unchanged` or
`not measured (<reason>)`. `regressed` needs two clean reproductions on the change plus the baseline
holding; a single sighting is `not measured (seen once)`. `improved` needs the baseline defect reproduced
twice and absent on the change. A failed run, a missing driver or a missing baseline is `not measured`.

## 9. Report

Add a "Runtime angles" section after "Break attempts", in the user's language:

```markdown
| Angle | Environment / platform | Baseline → change | Verdict | Evidence |
|---|---|---|---|---|
| ... | cloud / web 390x844 | ... | regressed/improved/unchanged/not measured (...) | ... |

Untried for budget: ...
```

Angle verdicts stay out of the matrix counts; a `regressed` on a scoped acceptance check also turns that
matrix row FAIL. Every `regressed` also goes in the confirmed issues list with steps and impact.
Artifacts stay in private scratch and pass evidence.md's secret scan; the checkout stays read-only.
