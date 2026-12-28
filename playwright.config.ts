/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defineConfig, devices } from '@playwright/test'
import { getChromeLaunchOptions } from './scripts/chrome'
import { fakeAcpAgentPort } from './e2e/fake-acp-agent-port'
import { portsToStart } from './e2e/ports-to-start'
import { idpCertSingleLine } from './e2e/saml-test-certs'

const isCI = !!process.env.CI
// Specs sign in again with one address; see `testOtpCooldownMs` (backend/src/auth/otp-constants.ts).
process.env.TEST_OTP_COOLDOWN_MS ??= '0'
const mockOidcPort = process.env.MOCK_OIDC_PORT ?? '9876'
const mockSamlPort = process.env.MOCK_SAML_PORT ?? '9877'
const fakeProviderPort = process.env.FAKE_PROVIDER_PORT ?? '9878'
const consumerVitePort = 1424
const onboardingVitePort = 1425
const consumerBackendPort = 8005

// OIDC: frontend 1421, backend 8002 (off :8000 so e2e doesn't collide with `make dev`)
const oidcVitePort = 1421
const oidcBackendPort = 8002

// SAML: frontend 1422, backend 8003 (off :8001 to keep both backends in their own band)
const samlVitePort = 1422
export const samlBackendPort = 8003

// Min-version gate: frontend 1423, backend 8004. A dedicated OIDC-mode backend
// with MIN_APP_VERSION pinned ABOVE the build-fixed VITE_APP_VERSION so every
// gated request from this build is genuinely below the server minimum. Backend
// env is per-webServer and fixed for its life, so simulating an out-of-date
// client requires its own server — the real-gate scenarios (hard-block +
// exempt-route coverage) run against it; the runtime-flip/header-coverage
// scenarios reuse the ungated OIDC frontend via `loginViaOidc`.
const gateVitePort = 1423
const gateBackendPort = 8004
const gateMinAppVersion = '99.0.0'

// Admin screens: an OIDC-mode backend whose env `sso` connection points at one login-hint IdP,
// with a second IdP free for specs that register their own connection.
const adminVitePort = 1427
export const adminBackendPort = 8008
/** The admin server, in the admin backend's process (`backend/src/dev.ts`): PGlite can't be shared across processes. */
const adminServerPort = 8009
const adminEnvIdpPort = Number(process.env.ADMIN_ENV_IDP_PORT ?? 9882)
const adminSpareIdpPort = Number(process.env.ADMIN_SPARE_IDP_PORT ?? 9883)
/** The mock DNS server `e2e/admin/mock-dns.ts` answers on, so admin specs can verify a domain. */
const adminDnsPort = process.env.ADMIN_DNS_PORT ?? '9884'
/**
 * One bootstrap admin per admin project and worker slot; see `e2e/admin/helpers.ts`. The helper keys
 * the email on `metadata.adminKey`, not the project name, which the extended config's browser
 * fan-out rewrites.
 */
const adminKeys = { desktop: 'admin', narrow: 'admin-narrow', policies: 'admin-policies' }
const adminBootstrapEmails = Object.values(adminKeys)
  .flatMap((project) => Array.from({ length: 8 }, (_, index) => `${project}-${index}@thunderbolt.test`))
  .join(',')

/** The admin backend's stdout, gitignored by `*.log`. Kept out of `test-results/`, which Playwright clears. */
const adminBackendLog = 'e2e/admin/backend.log'

/** Admin specs are `e2e/admin-<area>.spec.ts` and run only in the admin projects. */
const adminSpecs = /\/admin-[^/]*\.spec\.ts$/
/**
 * Admin specs that change org-wide policies, which would break the admin specs running beside them.
 * Only `admin-policies` runs them, one test at a time, in an invocation of its own:
 * `bunx playwright test --project=admin-policies`.
 */
const adminPolicySpecs = /\/admin-[^/]*\.policies\.spec\.ts$/
/**
 * `admin-policies` exists only when asked for: `E2E_POLICIES=true`, or a run that names the project.
 * A plain full run leaves it out, so it never runs beside the other admin specs. Naming it sets the
 * variable here, before the workers start, so they load the same projects.
 */
const namesPolicyProject = process.argv.some(
  (arg, index, args) =>
    arg === '--project=admin-policies' || (arg === '--project' && args[index + 1] === 'admin-policies'),
)
if (namesPolicyProject) {
  process.env.E2E_POLICIES = 'true'
}
const runsAdminPolicies = process.env.E2E_POLICIES === 'true'

const adminPorts = [Number(fakeAcpAgentPort), adminVitePort, adminServerPort]
/** The servers each project uses. */
const projectPorts = {
  consumer: [consumerVitePort, consumerBackendPort],
  onboarding: [onboardingVitePort, consumerBackendPort],
  oidc: [oidcVitePort, oidcBackendPort],
  saml: [samlVitePort, samlBackendPort],
  'min-version-gate': [oidcVitePort, oidcBackendPort, gateVitePort, gateBackendPort],
  admin: adminPorts,
  'admin-narrow': adminPorts,
  'admin-policies': adminPorts,
  artifact: [],
}
const startedPorts = portsToStart(projectPorts, process.argv)

const desktopChrome = { ...devices['Desktop Chrome'], launchOptions: getChromeLaunchOptions() }

// CI serves each frontend as a prebuilt bundle on `vite preview` (E2E_PREBUILT=false opts out); locally the dev
// server keeps iteration fast.
const prebuilt = (process.env.E2E_PREBUILT ?? String(isCI)) === 'true'

/**
 * One frontend variant. `VITE_*` values are baked in at build time, so each variant builds into its own outDir.
 * A development build keeps the `import.meta.env.DEV` surfaces specs use (Dev Settings, the en-XA pseudo-locale);
 * Vite derives DEV from NODE_ENV, so `--mode development` alone is not enough. E2E_SOURCE_MODULES serves the app
 * modules specs import by `/src/...` URL (scripts/e2e-source-modules.ts).
 */
const frontendServer = (name: string, port: number, env: Record<string, string>) => {
  const outDir = `dist-e2e/${name}`
  return {
    command: prebuilt
      ? `bun run build -- --mode development --outDir ${outDir} && bun run preview -- --outDir ${outDir} --port ${port} --strictPort`
      : `bun run dev -- --port ${port}`,
    url: `http://localhost:${port}`,
    reuseExistingServer: !isCI,
    // Covers the build on a cold runner.
    timeout: prebuilt ? 240_000 : 120_000,
    env: prebuilt ? { ...env, NODE_ENV: 'development', E2E_SOURCE_MODULES: 'true' } : env,
  }
}

// `--watch` lets a local run reuse a warm backend across edits; CI boots each backend once.
const backendRun = (entry: string) => `cd backend && bun run ${isCI ? '' : '--watch '}${entry}`
const backendCommand = backendRun('src/index.ts')

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  // A full run starts 11 app servers, a fake ACP agent, a fake provider and 4 mock IdPs on one machine. Dev servers
  // transpile on first request, and a second worker starved that cold transpile, so they get one worker.
  // Prebuilt frontends serve static files, leaving the CPU to the browsers and backends.
  workers: prebuilt ? 3 : 1,
  reporter: isCI ? 'blob' : 'list',
  // 60s per test: the heaviest specs (loginViaOidc SSO round-trip → lazy-route
  // navigation → form submit → PowerSync row) brush a 30s budget on a busy
  // 4-vCPU runner. expect floor at 10s for the same reason.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  use: {
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    storageState: undefined,
  },
  projects: [
    {
      name: 'consumer',
      testIgnore: adminSpecs,
      testMatch: /consumer-.*\.spec\.ts$/,
      use: {
        ...desktopChrome,
        baseURL: `http://localhost:${consumerVitePort}`,
      },
    },
    {
      name: 'onboarding',
      testIgnore: adminSpecs,
      testMatch: /onboarding-.*\.spec\.ts$/,
      use: { ...desktopChrome, baseURL: `http://localhost:${onboardingVitePort}` },
    },
    {
      name: 'oidc',
      testIgnore: adminSpecs,
      // ACP + proxy specs use the OIDC mock IdP via `loginViaOidc`, so they
      // belong in this project alongside the auth flow tests. Anchor to
      // `.spec.ts$` so non-spec helpers under e2e/ (mock-saml-idp.ts,
      // saml-test-certs.ts, helpers.ts) are never misclassified as test files.
      testMatch: /(?:oidc|acp-|proxy-).*\.spec\.ts$/,
      use: {
        ...desktopChrome,
        baseURL: `http://localhost:${oidcVitePort}`,
      },
    },
    {
      name: 'saml',
      testIgnore: adminSpecs,
      // Anchor to `.spec.ts$` — a bare /saml/ also matched the helper files
      // (mock-saml-idp.ts, saml-test-certs.ts), making Playwright treat them as
      // test files and break `playwright test --list` ("test file should not
      // import test file").
      testMatch: /saml.*\.spec\.ts$/,
      use: {
        ...desktopChrome,
        baseURL: `http://localhost:${samlVitePort}`,
      },
    },
    {
      // Min-version gate specs. baseURL points at the UNGATED OIDC frontend
      // (:1421) so `loginViaOidc` (relative `/`) drives the run-normally,
      // runtime-flip, and header-coverage scenarios; the hard-block scenario
      // navigates to the GATED frontend (:1423) by absolute URL and the
      // exempt-route scenario probes the gated backend (:8004) directly.
      name: 'min-version-gate',
      testIgnore: adminSpecs,
      testMatch: /min-version-gate\.spec\.ts$/,
      use: {
        ...desktopChrome,
        baseURL: `http://localhost:${oidcVitePort}`,
      },
    },
    {
      name: 'admin',
      testMatch: adminSpecs,
      testIgnore: adminPolicySpecs,
      metadata: { adminKey: adminKeys.desktop },
      use: { ...desktopChrome, baseURL: `http://localhost:${adminVitePort}` },
    },
    {
      // The phone-width layout: only the flows tagged `@narrow`, at least one per admin screen. The nightly runs all of
      // `admin` on phones.
      name: 'admin-narrow',
      testMatch: adminSpecs,
      testIgnore: adminPolicySpecs,
      grep: /@narrow/,
      metadata: { adminKey: adminKeys.narrow },
      use: { ...desktopChrome, viewport: { width: 400, height: 860 }, baseURL: `http://localhost:${adminVitePort}` },
    },
    ...(!runsAdminPolicies
      ? []
      : [
          {
            // Org-wide policy changes: run alone and serially.
            name: 'admin-policies',
            testMatch: adminPolicySpecs,
            // One worker, test after test: these change state every other test sees.
            fullyParallel: false,
            workers: 1,
            metadata: { adminKey: adminKeys.policies },
            use: { ...desktopChrome, baseURL: `http://localhost:${adminVitePort}` },
          },
        ]),
    {
      // Playwright serves the artifact host page so the sandboxed iframe has a parent
      // with an HTTPS origin. This project needs no running app or baseURL.
      // Anchor to a leading `/` and forbid `/` in the name so the match is the FILENAME,
      // not the worktree dir "feat-html-artifact-tool" (which also contains "artifact-").
      name: 'artifact',
      testMatch: /\/artifact-[^/]*\.spec\.ts$/,
      use: desktopChrome,
    },
  ],
  webServer: [
    ...[consumerVitePort, onboardingVitePort].map((port) => frontendServer(port === consumerVitePort ? 'consumer' : 'onboarding', port, {
      // A shell/.env VITE_AUTH_MODE=sso would otherwise use SSO against a consumer backend.
      VITE_AUTH_MODE: 'thunderbolt',
      VITE_SKIP_ONBOARDING: String(port === consumerVitePort),
      // Keep the email entry page instead of silently creating an anonymous session.
      VITE_AUTH_ENABLE_ANONYMOUS: 'false',
      VITE_BYPASS_WAITLIST: 'false',
      VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${consumerBackendPort}/v1`,
      VITE_THUNDERBOLT_CLOUD_SERVICE_URL: `http://localhost:${consumerBackendPort}/v1`,
    })),
    // --- Consumer backend ---
    {
      command: backendCommand,
      url: `http://localhost:${consumerBackendPort}/v1/health`,
      reuseExistingServer: !isCI,
      timeout: 120_000,
      env: {
        PORT: String(consumerBackendPort),
        AUTH_MODE: 'consumer',
        // Enables the fixed test OTP and leaves development-only PowerSync defaults unset.
        NODE_ENV: 'test',
        ANTHROPIC_API_KEY: 'e2e-fake-provider-key',
        // The native Messages SDK appends /v1/messages to this API root.
        ANTHROPIC_BASE_URL: `http://localhost:${fakeProviderPort}`,
        // New email-code users need approval even when WAITLIST_ENABLED is false.
        WAITLIST_AUTO_APPROVE_DOMAINS: 'thunderbolt.test',
        BETTER_AUTH_URL: `http://localhost:${consumerBackendPort}`,
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        APP_URL: `http://localhost:${consumerVitePort}`,
        CORS_ORIGINS: `http://localhost:${consumerVitePort},http://localhost:${onboardingVitePort}`,
        TRUSTED_ORIGINS: `http://localhost:${consumerVitePort},http://localhost:${onboardingVitePort}`,
        RATE_LIMIT_ENABLED: 'false',
        DATABASE_DRIVER: 'pglite',
      },
    },
    // --- OIDC frontend ---
    frontendServer('oidc', oidcVitePort, {
      VITE_AUTH_MODE: 'sso',
      VITE_SKIP_ONBOARDING: 'true',
      // Explicit cloud URL so the frontend hits the test-mode OIDC backend on 8002,
      // not the dev backend on 8000 if one happens to be running.
      VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${oidcBackendPort}/v1`,
    }),
    // --- OIDC backend ---
    {
      // Bypass `bun run dev` (which goes through scripts/dev.sh — lives in stacked PR #862)
      command: backendCommand,
      url: `http://localhost:${oidcBackendPort}/v1/health`,
      // Locally reuse a warm e2e backend across runs for fast iteration; it binds a
      // dedicated port (8002), distinct from the dev backend on :8000, so a stray dev
      // server is never reused. In CI always boot fresh.
      reuseExistingServer: !isCI,
      timeout: 120_000,
      env: {
        PORT: String(oidcBackendPort),
        AUTH_MODE: 'oidc',
        OIDC_CLIENT_ID: 'thunderbolt-app',
        OIDC_CLIENT_SECRET: 'thunderbolt-dev-secret',
        OIDC_ISSUER: `http://localhost:${mockOidcPort}`,
        BETTER_AUTH_URL: `http://localhost:${oidcBackendPort}`,
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        APP_URL: `http://localhost:${oidcVitePort}`,
        CORS_ORIGINS: `http://localhost:${oidcVitePort}`,
        TRUSTED_ORIGINS: `http://localhost:${oidcVitePort},http://localhost:${mockOidcPort}`,
        RATE_LIMIT_ENABLED: 'false',
        DATABASE_DRIVER: 'pglite',
      },
    },
    // --- SAML frontend ---
    frontendServer('saml', samlVitePort, {
      VITE_AUTH_MODE: 'sso',
      VITE_SKIP_ONBOARDING: 'true',
      VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${samlBackendPort}/v1`,
    }),
    // --- SAML backend ---
    {
      // Bypass `bun run dev` (which goes through scripts/dev.sh — lives in stacked PR #862)
      command: backendCommand,
      url: `http://localhost:${samlBackendPort}/v1/health`,
      // Locally reuse a warm e2e backend across runs — see OIDC backend comment above.
      reuseExistingServer: !isCI,
      timeout: 120_000,
      env: {
        PORT: String(samlBackendPort),
        AUTH_MODE: 'saml',
        SAML_ENTRY_POINT: `http://localhost:${mockSamlPort}/saml/sso`,
        SAML_ENTITY_ID: 'e2e-saml-sp',
        SAML_IDP_ISSUER: `http://localhost:${mockSamlPort}`,
        SAML_CERT: idpCertSingleLine,
        BETTER_AUTH_URL: `http://localhost:${samlBackendPort}`,
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        APP_URL: `http://localhost:${samlVitePort}`,
        CORS_ORIGINS: `http://localhost:${samlVitePort}`,
        TRUSTED_ORIGINS: `http://localhost:${samlVitePort},http://localhost:${mockSamlPort}`,
        RATE_LIMIT_ENABLED: 'false',
        DATABASE_DRIVER: 'pglite',
      },
    },
    // --- Min-version-gate frontend ---
    frontendServer('min-version-gate', gateVitePort, {
      VITE_AUTH_MODE: 'sso',
      VITE_SKIP_ONBOARDING: 'true',
      // Point this frontend at the gated backend so its `/config` fetch returns
      // `minAppVersion` and the client renders <UpgradeRequired> from a real
      // server response (the hard-block scenario).
      VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${gateBackendPort}/v1`,
    }),
    // --- Min-version-gate backend ---
    {
      command: backendCommand,
      url: `http://localhost:${gateBackendPort}/v1/health`,
      // Locally reuse a warm e2e backend across runs — see OIDC backend comment above.
      reuseExistingServer: !isCI,
      timeout: 120_000,
      env: {
        PORT: String(gateBackendPort),
        AUTH_MODE: 'oidc',
        OIDC_CLIENT_ID: 'thunderbolt-app',
        OIDC_CLIENT_SECRET: 'thunderbolt-dev-secret',
        OIDC_ISSUER: `http://localhost:${mockOidcPort}`,
        BETTER_AUTH_URL: `http://localhost:${gateBackendPort}`,
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        APP_URL: `http://localhost:${gateVitePort}`,
        CORS_ORIGINS: `http://localhost:${gateVitePort}`,
        TRUSTED_ORIGINS: `http://localhost:${gateVitePort},http://localhost:${mockOidcPort}`,
        RATE_LIMIT_ENABLED: 'false',
        DATABASE_DRIVER: 'pglite',
        // The lever under test: pin the server minimum above the build-fixed
        // VITE_APP_VERSION so this build is always below-min against this backend.
        MIN_APP_VERSION: gateMinAppVersion,
      },
    },
    // --- Fake ACP agent (admin Agents spec) ---
    {
      command: `bun backend/src/test-utils/fake-acp-agent.ts --port ${fakeAcpAgentPort}`,
      url: `http://127.0.0.1:${fakeAcpAgentPort}/health`,
      reuseExistingServer: !isCI,
      timeout: 30_000,
    },
    // --- Admin frontend ---
    frontendServer('admin', adminVitePort, {
      VITE_AUTH_MODE: 'sso',
      VITE_SKIP_ONBOARDING: 'true',
      VITE_THUNDERBOLT_CLOUD_URL: `http://localhost:${adminBackendPort}/v1`,
    }),
    // --- Admin backend ---
    {
      // The public server and the admin server, in one process. Teed so specs can read the dev log,
      // e.g. an invitation's link (`readInviteUrl`).
      command: `${backendRun('src/dev.ts')} 2>&1 | tee ../${adminBackendLog}`,
      // The admin server starts last, once the public server has migrated.
      url: `http://localhost:${adminServerPort}/v1/health`,
      reuseExistingServer: !isCI,
      timeout: 120_000,
      env: {
        PORT: String(adminBackendPort),
        ADMIN_PORT: String(adminServerPort),
        ADMIN_API_URL: `http://localhost:${adminServerPort}/v1`,
        AUTH_MODE: 'oidc',
        OIDC_CLIENT_ID: 'thunderbolt-app',
        OIDC_CLIENT_SECRET: 'thunderbolt-dev-secret',
        OIDC_ISSUER: `http://localhost:${adminEnvIdpPort}`,
        BOOTSTRAP_ADMIN_EMAILS: adminBootstrapEmails,
        // Every email-code sign-in becomes a member, so specs can seed members without invitations.
        OPEN_SIGNUP_ENABLED: 'true',
        NODE_ENV: 'test',
        // Members chat with the built-in agent through the fake provider, as on the consumer backend.
        ANTHROPIC_API_KEY: 'e2e-fake-provider-key',
        ANTHROPIC_BASE_URL: `http://localhost:${fakeProviderPort}`,
        BETTER_AUTH_URL: `http://localhost:${adminBackendPort}`,
        BETTER_AUTH_SECRET: 'e2e-test-secret-at-least-32-characters-long',
        SECRETS_ENCRYPTION_KEY: 'ZTJlLXNlY3JldHMta2V5LTAxMjM0NTY3ODlhYmNkZWY=',
        APP_URL: `http://localhost:${adminVitePort}`,
        CORS_ORIGINS: `http://localhost:${adminVitePort}`,
        // The SAML IdP posts its response from its own origin, so it is trusted alongside the OIDC IdPs.
        TRUSTED_ORIGINS: [adminVitePort, adminEnvIdpPort, adminSpareIdpPort, mockSamlPort]
          .map((port) => `http://localhost:${port}`)
          .join(','),
        TEST_DNS_SERVERS: `127.0.0.1:${adminDnsPort}`,
        // The org MCP fake server (`e2e/global-setup.ts`): the proxy refuses loopback otherwise.
        TEST_PROXY_ALLOWED_HOSTS: '127.0.0.1:9886',
        RATE_LIMIT_ENABLED: 'false',
        DATABASE_DRIVER: 'pglite',
      },
    },
  ].filter(({ url }) => startedPorts.includes(Number(new URL(url).port))),
})
