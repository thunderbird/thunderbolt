/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Global test setup
 *
 * This file is preloaded before any tests run to initialize expensive resources.
 * Add it to bunfig.toml preload array to ensure it runs first.
 */
import { afterAll } from 'bun:test'
import { closeSharedIsolatedTestDb, testDbManager } from './db'
import { testSecretsEncryptionKey } from './settings'

// Tests use PGlite (in-memory). The dev-env PR flipped the default driver from
// pglite to postgres; preload the test driver explicitly so db/client.ts doesn't
// throw at module load when DATABASE_URL is not set (e.g. swagger.test.ts and
// other tests that transitively import createApp from @/index).
// db/client.ts itself now guards against `DATABASE_URL=postgresql://...` when
// DRIVER=pglite (falls back to in-memory), so no need to `delete` it here.
process.env.DATABASE_DRIVER = 'pglite'

// Disable rate limiting in tests: RateLimiterDrizzle uses its own internal
// queries that bypass PGlite transaction isolation, which breaks test cleanup
process.env.RATE_LIMIT_ENABLED = 'false'

// Force deterministic Better Auth secret for tests — must override any .env value
// so that test signToken() helpers produce matching signatures
process.env.BETTER_AUTH_SECRET = 'better-auth-secret-12345678901234567890'

// Fixed key for sealing org secrets and SSO configs; a developer's real key must never seal test data
process.env.SECRETS_ENCRYPTION_KEY = testSecretsEncryptionKey
delete process.env.SECRETS_DECRYPTION_KEYS

// A developer's .env often carries a test theme; suites that want branding set it themselves.
delete process.env.BRANDING

// Initialize the database before any tests run
console.log('🔧 Initializing test database...')
await testDbManager.initialize()
console.log('✅ Test database ready')

// Mock global fetch to catch accidental network calls in tests
const originalFetch = globalThis.fetch
globalThis.fetch = Object.assign(
  (...args: Parameters<typeof fetch>) => {
    const url = args[0] instanceof Request ? args[0].url : args[0]?.toString()
    throw new Error(
      `Attempted to call fetch("${url}") in a test. Please use dependency injection (pass fetchFn to createApp) instead.`,
    )
  },
  { preconnect: () => {} }, // Mock the preconnect method that Bun's fetch has
)

// Store original for tests that need to opt-in
;(globalThis as any).__originalFetch = originalFetch

// Close PGlite after all tests complete.
// PGlite 0.4.x leaves WASM worker threads open without an explicit close(),
// causing Bun to crash with exit code 99 when running --rerun-each.
// Using afterAll() from bun:test runs cleanup inside the test runner's
// own lifecycle, before Bun terminates worker threads on process exit.
afterAll(async () => {
  await Promise.all([
    testDbManager.close(),
    // Release the shared isolated instance used by suites that need their own connection.
    closeSharedIsolatedTestDb(),
    // Also close the db/client singleton if it was lazily loaded (e.g. swagger.test.ts)
    import('@/db/client').then(({ closeDb }) => closeDb()),
  ]).catch(() => {})
})
