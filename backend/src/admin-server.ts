/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { createBrandingAssets } from '@/branding/assets'
import { startBranding, type BrandingDeps } from '@/branding/start'
import { createCorsMiddleware } from '@/config/cors'
import { listenHostname, serverIdleTimeoutSecs } from '@/config/listen'
import { createStandaloneLogger } from '@/config/logger'
import { getCorsOriginsList, getSettings, type Settings } from '@/config/settings'
import type { db as DbType } from '@/db/client'
import { migrationsTable } from '@/db/migrations-table'
import { resultRows } from '@/db/result-rows'
import { createIdentityAdminRoutes } from '@/identity/admin/routes'
import { createAuditRequestContext } from '@/identity/audit/request-context'
import { createAuditRoutes } from '@/identity/audit/routes'
import { createAppVersionMiddleware } from '@/middleware/app-version'
import { createErrorHandlingMiddleware } from '@/middleware/error-handling'
import { createHttpLoggingMiddleware } from '@/middleware/http-logging'
import { createOrgAdminRoutes } from '@/org/routes'
import type { OrgUpstreamDeps } from '@/org/upstream'
import { createSafeFetch } from '@/utils/url-validation'
import { sql } from 'drizzle-orm'
import { Elysia } from 'elysia'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from 'pino'

type AdminAppDeps = {
  database: typeof DbType
  logger: Pick<Logger, 'info'>
  /** CORS, the access log and the app-version gate read these; the admin check reads `getSettings()`. */
  settings?: Settings
  /** The org admin routes' upstream calls (connection tests) go through these. */
  upstream?: OrgUpstreamDeps
  /** Where a branding save reloads the stored branding and downloads fonts from; defaults to this database and Google Fonts. */
  branding?: BrandingDeps
}

/**
 * CORS for the admin server: exactly the listed origins, never `*`, and no credentials. It reads
 * no cookies, so a browser has nothing to attach.
 */
const adminCorsSettings = (settings: Settings) => ({
  ...settings,
  corsOrigins: getCorsOriginsList(settings)
    .filter((origin) => origin !== '*')
    .join(','),
  corsAllowCredentials: false,
})

/** The branding deps of a real admin server: this database's assets, and fonts from Google through the SSRF-safe fetch. */
const defaultBrandingDeps = (database: typeof DbType, settings: Settings): BrandingDeps => ({
  assets: createBrandingAssets(database),
  fontDownloads: {
    fetchFn: createSafeFetch(globalThis.fetch, undefined, { httpsOnly: true }),
    logger: createStandaloneLogger(settings),
  },
})

/**
 * The admin server: the org admin API, on its own port and its own service, which is not public.
 * Its routes accept only an admin pass or an admin API key (`createAdminMacro`). It mounts no
 * Better Auth handler: the `auth` instance serves the admin services' server-only calls (SCIM
 * connections, API keys) and the sign-in email sent when a waitlist request is approved, and nothing else.
 */
export const createAdminApp = async ({
  database,
  logger,
  settings = getSettings(),
  upstream,
  branding = defaultBrandingDeps(database, settings),
}: AdminAppDeps) => {
  const auth = createAuth(database, {}, { adminApiKeys: true })
  // Traces, when OTEL is configured, go out without bodies or credential headers (`trace-redaction.ts`).
  const { instrumentation } = await import('@/config/instrumentation')
  const app = new Elysia({ prefix: '/v1' })
  return (instrumentation ? app.use(instrumentation) : app)
    .use(createCorsMiddleware(adminCorsSettings(settings)))
    .use(createHttpLoggingMiddleware(logger, settings.trustedProxy))
    .use(createAuditRequestContext())
    .use(createAppVersionMiddleware(settings))
    .use(createErrorHandlingMiddleware())
    .get('/health', () => ({ status: 'ok' }))
    .use(createAuditRoutes(auth, database))
    .use(createIdentityAdminRoutes(auth, database))
    .use(createOrgAdminRoutes(auth, database, branding, upstream))
}

/** When the newest migration this build ships was generated: Drizzle records it as `created_at`. */
export const latestMigrationTime = async () => {
  const { getMigrationsFolder } = await import('@/db/client')
  const journal = JSON.parse(await readFile(join(getMigrationsFolder(), 'meta', '_journal.json'), 'utf8')) as {
    entries: { when: number }[]
  }
  return Math.max(...journal.entries.map((entry) => entry.when))
}

/** Postgres's undefined_table and invalid_schema_name, which PGlite reports alike. */
const missingRelationCodes = new Set(['42P01', '3F000'])

/** Whether `error`, or the driver error Drizzle wraps in it, says a table or schema doesn't exist. */
const isMissingRelation = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && missingRelationCodes.has(code)) {
    return true
  }
  const cause = (error as { cause?: unknown } | null)?.cause
  return cause !== undefined && cause !== error && isMissingRelation(cause)
}

/**
 * Whether the migration generated at `latestMigrationTime` has been applied. A database without the
 * migrations table hasn't been migrated yet; any other failure (a wrong password, an unreachable
 * host) is thrown, not waited out.
 */
export const isSchemaCurrent = async (database: Pick<typeof DbType, 'execute'>, latestMigrationTime: number) => {
  try {
    const table = sql`${sql.identifier(migrationsTable.schema)}.${sql.identifier(migrationsTable.table)}`
    const result: unknown = await database.execute(
      sql`select 1 from ${table} where created_at >= ${latestMigrationTime} limit 1`,
    )
    return resultRows(result).length > 0
  } catch (error) {
    if (isMissingRelation(error)) {
      return false
    }
    throw error
  }
}

type SchemaWait = {
  /** When the newest migration this build ships was generated (`latestMigrationTime()`). */
  latestMigrationTime: number
  pollMs?: number
  timeoutMs?: number
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
}

/**
 * Wait for the public server to migrate the database, polling every `pollMs`, and throw after
 * `timeoutMs`. The admin server never migrates: two services racing to migrate one database is how
 * a deploy breaks, and on Kubernetes or ECS nothing starts it after the public server.
 */
export const waitForSchema = async (
  database: Pick<typeof DbType, 'execute'>,
  log: Pick<Logger, 'info'>,
  { latestMigrationTime, pollMs = 2_000, timeoutMs = 5 * 60_000, sleep = Bun.sleep, now = Date.now }: SchemaWait,
) => {
  const deadline = now() + timeoutMs
  while (!(await isSchemaCurrent(database, latestMigrationTime))) {
    if (now() >= deadline) {
      throw new Error(
        `The database schema is behind this build: its newest migration, generated ${new Date(latestMigrationTime).toISOString()}, was not applied within ${timeoutMs / 1000} s. The public server applies migrations; check that it started.`,
      )
    }
    log.info('Waiting for the public server to migrate the database')
    await sleep(pollMs)
  }
}

/** Wait for the schema, then serve the admin API on `ADMIN_PORT`. Runs no migrations and no sweeps. */
export const startAdminServer = async ({ database }: { database: typeof DbType }) => {
  const settings = getSettings()
  const log = createStandaloneLogger(settings)
  await waitForSchema(database, log, { latestMigrationTime: await latestMigrationTime() })
  // The invitation emails read the stored branding; downloads finish in the background.
  const branding = defaultBrandingDeps(database, settings)
  await startBranding(database, branding)
  const app = await createAdminApp({ database, logger: log, branding })
  const hostname = listenHostname()
  app.listen({ hostname, port: settings.adminPort, idleTimeout: serverIdleTimeoutSecs }, () => {
    log.info({ hostname, port: settings.adminPort }, 'Admin server started')
  })
  return app
}

if (import.meta.main) {
  // Before the schema wait, so a shutdown while waiting exits cleanly too.
  process.on('SIGINT', () => process.exit(0))
  process.on('SIGTERM', () => process.exit(0))
  const { db } = await import('@/db/client')
  try {
    await startAdminServer({ database: db })
  } catch (error) {
    createStandaloneLogger(getSettings()).error({ err: error }, 'Failed to start the admin server')
    process.exit(1)
  }
}
