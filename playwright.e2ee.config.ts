/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Dedicated Playwright config for the PowerSync + Postgres E2EE suite. Separate
 * from the root `playwright.config.ts` (which runs auth/gate/artifact projects on
 * ephemeral pglite backends) because these specs need a REAL Postgres + a running
 * PowerSync service. Boot the harness and run via scripts/run-e2ee-powersync.sh,
 * which starts powersync-service/docker-compose.yml and passes E2E_POSTGRES_PORT
 * / E2E_POWERSYNC_PORT through to this config and to e2e/e2ee/db.ts.
 */

import { defineConfig, devices } from '@playwright/test'
import { getChromeLaunchOptions } from './scripts/chrome'
import { testOrgEscrowPublicKey } from './e2e/e2ee/org-escrow-key'

const isCI = !!process.env.CI
// Several devices sign in with one address; see `testOtpCooldownMs` (backend/src/auth/otp-constants.ts).
process.env.TEST_OTP_COOLDOWN_MS ??= '0'
// Opt-in local speedups (see scripts/run-e2ee-powersync.sh):
//   E2EE_SKIP_BUILD=1 — reuse the existing dist/ instead of a cold prod build.
//     A spec-only or backend-only change does not touch the frontend bundle, so
//     the multi-minute `vite build` is pure waste on repeat runs. Requires a
//     dist/ from a prior full run; `vite preview` fails loudly without one.
//   E2EE_WORKERS=N — parallelize across tests (a `describe.serial` block stays
//     on one worker, in order). Tests that can run together never share an
//     account, so data is isolated. The ceiling is CPU and RAM: several wa-sqlite
//     contexts thrash a constrained runner and produce FALSE failures, so raise
//     this deliberately (2–3 on a capable box). CI's 4-vCPU runners use 2
//     (e2e.yml). Default: 1.
const skipBuild = !!process.env.E2EE_SKIP_BUILD
const workers = process.env.E2EE_WORKERS ? Number(process.env.E2EE_WORKERS) : 1
const frontendPort = 1423
const backendPort = 8004
// A second, GATED backend sharing the same Postgres + secrets, with
// MIN_APP_VERSION pinned above any real build so the version gate is genuinely
// tripped. migration.spec.ts probes its /v1/powersync/token to assert a below-min
// client is 426'd (the hard-cutover guard, plan §6.2). The gate runs before auth,
// so the probe needs no session.
const gatedBackendPort = 8005
const gateMinAppVersion = '99.0.0'
const postgresPort = process.env.E2E_POSTGRES_PORT ?? '5434'
const powersyncPort = process.env.E2E_POWERSYNC_PORT ?? '8081'
// Where the Postgres and PowerSync containers listen. Defaults to this machine;
// set it when the containers run on another host (a remote Docker daemon).
const servicesHost = process.env.E2E_SERVICES_HOST ?? 'localhost'
// Passkeys run as their own invocation. With PASSKEY_ENABLED every sync setup
// offers a passkey step, which the other specs don't expect, so this flag turns
// the backend setting on and narrows the run to the passkey specs.
const passkeyRun = process.env.E2E_PASSKEY_ENABLED === 'true'
const passkeySpecs = '**/e2e/e2ee/passkey-*.spec.ts'

const databaseUrl = `postgresql://postgres:postgres@${servicesHost}:${postgresPort}/postgres`

const backendEnv = (port: number, extra: Record<string, string> = {}): Record<string, string> => ({
  APP_URL: `http://localhost:${frontendPort}`,
  AUTH_MODE: 'consumer',
  BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
  SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
  BETTER_AUTH_URL: `http://localhost:${port}`,
  CORS_ORIGINS: `http://localhost:${frontendPort}`,
  DATABASE_DRIVER: 'postgres',
  DATABASE_URL: databaseUrl,
  // Pinned empty so a developer's `backend/.env` can't gate the "ungated"
  // backend — `getSettings()` reads the process env, and a local MIN_APP_VERSION
  // would 426 every app request and fail the hard-cutover guard spec.
  MIN_APP_VERSION: '',
  // Lets TEST_OTP_COOLDOWN_MS apply and makes every sign-in code the fixed test one.
  NODE_ENV: 'test',
  // Org escrow (THU-804) enabled suite-wide: every AK create/change in every
  // spec must persist an org envelope, which exercises the required-when-enabled
  // path across setup/rotate/upgrade. org-escrow.spec.ts holds the private key.
  // The backend takes no escrow key (THU-866) — the wrap target is the frontend
  // pin below, and this flag only makes the envelope mandatory.
  ORG_ESCROW_ENABLED: 'true',
  PASSKEY_ENABLED: passkeyRun ? 'true' : 'false',
  PORT: String(port),
  POSTHOG_API_KEY: '',
  POWERSYNC_JWT_KID: 'powersync-dev',
  POWERSYNC_JWT_SECRET: 'powersync-dev-secret-change-in-production',
  POWERSYNC_URL: `http://${servicesHost}:${powersyncPort}`,
  RATE_LIMIT_ENABLED: 'false',
  TRUSTED_ORIGINS: `http://localhost:${frontendPort}`,
  WAITLIST_AUTO_APPROVE_DOMAINS: 'e2e.test',
  WAITLIST_ENABLED: 'true',
  ...extra,
})

export default defineConfig({
  // `./e2e` rather than `./e2e/e2ee`, narrowed by testMatch to the same files.
  // The rootDir a run records is baked into its blob report, and
  // `playwright merge-reports` refuses to combine blobs recorded under
  // different roots — so pointing this at the subdirectory made the CI report
  // job abort the moment this suite's blobs started being merged. Sharing
  // `./e2e` with playwright.config.ts also keeps every path in the merged
  // report honest (`e2ee/migration.spec.ts`, not a bare `migration.spec.ts`).
  // Match on `e2e/e2ee/` rather than `e2ee/`: testMatch sees the absolute path,
  // so a bare directory name can also match an ancestor (see the `artifact`
  // project in playwright.config.ts, which hit exactly that).
  testDir: './e2e',
  testMatch: passkeyRun ? passkeySpecs : '**/e2e/e2ee/**/*.spec.ts',
  testIgnore: passkeyRun ? undefined : passkeySpecs,
  // `--shard` then splits by test too. By file, one CI shard got twice the work of another.
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  workers,
  reporter: isCI ? 'blob' : 'list',
  // These are heavy multi-device flows (build + several OTP logins
  // + cross-device sync waits) run two at a time on a constrained CI runner; 120s per
  // test is too tight once the migration itself succeeds and the follower/recovery
  // phases run.
  timeout: 240_000,
  expect: { timeout: 15_000 },
  use: {
    ...devices['Desktop Chrome'],
    launchOptions: getChromeLaunchOptions(),
    baseURL: `http://localhost:${frontendPort}`,
    permissions: ['clipboard-read', 'clipboard-write'],
    screenshot: 'only-on-failure',
    storageState: undefined,
    trace: 'on-first-retry',
  },
  webServer: [
    {
      // Serve a production BUILD via `vite preview`, NOT the dev server. This
      // suite boots several browser contexts, and the vite dev server compiles
      // the wa-sqlite worker + WASM on demand — too slowly under CI load for a
      // second context to initialize its local DB within the app's 30s
      // dbReadyTimeout, which surfaced as "Failed to initialize app". A prebuilt
      // bundle serves those assets statically so DB init is fast and
      // deterministic (and the whole suite runs faster).
      // E2EE_SKIP_BUILD reuses the dist/ from a prior run — the build is the
      // single largest fixed cost and a spec/backend-only change never
      // invalidates it.
      command: `${skipBuild ? '' : 'bun run build && '}bun run preview -- --port ${frontendPort} --strictPort`,
      url: `http://localhost:${frontendPort}`,
      reuseExistingServer: false,
      // Covers the one-time production build + preview startup on a cold runner.
      timeout: 240_000,
      env: {
        VITE_AUTH_MODE: 'consumer',
        // The escrow trust root (THU-866): the client wraps the AK only to this
        // pinned key, never to whatever GET /encryption/org-key returns. REQUIRED
        // here, not optional — the backend below runs with ORG_ESCROW_ENABLED and
        // 400s every setup/rotate/upgrade that arrives without an envelope, so a
        // missing pin fails the whole suite rather than degrading quietly.
        VITE_ORG_ESCROW_PUBLIC_KEY: testOrgEscrowPublicKey,
        VITE_SKIP_ONBOARDING: 'true',
        VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${backendPort}/v1`,
      },
    },
    {
      command: 'cd backend && bun run src/index.ts',
      url: `http://localhost:${backendPort}/v1/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: backendEnv(backendPort),
    },
    {
      // Self-contained pglite backend: the below-min probe hits the version gate
      // (which runs BEFORE auth/DB), so this needs no shared Postgres — keeping it
      // off the harness DB avoids a concurrent migrate race with the main backend.
      command: 'cd backend && bun run src/index.ts',
      url: `http://localhost:${gatedBackendPort}/v1/health`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: {
        APP_URL: `http://localhost:${frontendPort}`,
        AUTH_MODE: 'consumer',
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        BETTER_AUTH_URL: `http://localhost:${gatedBackendPort}`,
        CORS_ORIGINS: `http://localhost:${frontendPort}`,
        DATABASE_DRIVER: 'pglite',
        PORT: String(gatedBackendPort),
        POSTHOG_API_KEY: '',
        RATE_LIMIT_ENABLED: 'false',
        TRUSTED_ORIGINS: `http://localhost:${frontendPort}`,
        MIN_APP_VERSION: gateMinAppVersion,
      },
    },
  ],
})
