/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createMainRoutes } from '@/api/routes'
import { createHealthRoutes } from '@/api/health'
import { createBetterAuthPlugin } from '@/auth/elysia-plugin'
import { createCaptchaRoutes } from '@/auth/captcha-routes'
import { createCaptchaProvider } from '@/auth/captcha'
import { createGoogleAuthRoutes } from '@/auth/google'
import { createMicrosoftAuthRoutes } from '@/auth/microsoft'
import { createOidcConfigRoutes } from '@/auth/oidc'
import { createSsoDesktopCallbackRoutes } from '@/auth/sso-desktop-callback'
import { createStandaloneLogger } from '@/config/logger'
import { createCorsMiddleware } from '@/config/cors'
import { listenHostname, serverIdleTimeoutSecs } from '@/config/listen'
import { getCorsOriginsList, getSettings } from '@/config/settings'
import { type db as DbType, runMigrations } from '@/db/client'
import { reencryptStoredSecrets } from '@/db/reencrypt-secrets'
import { createAdminPassRoutes } from '@/identity/admin-pass-routes'
import { createClientAuditRoutes } from '@/identity/audit/client-routes'
import { createAuditRequestContext } from '@/identity/audit/request-context'
import { createInvitationRoutes } from '@/identity/invitations/routes'
import { ensureImplicitOrganization } from '@/identity/organization'
import { resumeScimRetirements } from '@/identity/scim/connections'
import { createAuth } from '@/auth/auth'
import { ensureEnvSsoConnection } from '@/identity/sso-connections'
import { createSsoRoutes } from '@/identity/sso-routes'
import { releaseOpenHolds } from '@/inference/managed-request'
import { createInferenceRoutes } from '@/inference/routes'
import { seedUsageQuotas } from '@/inference/usage-quotas'
import { createAppVersionMiddleware } from '@/middleware/app-version'
import { deleteEnvelopesOfRevokedDevices, deleteExpiredCaptchaChallenges, deleteExpiredOrConsumedNonces } from '@/dal'
import { sweepIdleAnonymousUsers } from '@/auth/idle-anonymous-users'
import { createErrorHandlingMiddleware } from '@/middleware/error-handling'
import { createHttpLoggingMiddleware } from '@/middleware/http-logging'
import {
  createAuthIpRateLimit,
  createAuthPluginIpRateLimit,
  createIpTierRateLimit,
  createUserTierRateLimit,
  createRateLimitConsumer,
} from '@/middleware/rate-limit'
import { createOrgAgentWsRoutes } from '@/org/agent-ws'
import { createOrgResourceDenialRecorder } from '@/org/audit'
import { createOrgMcpProxyResolver } from '@/org/mcp-proxy'
import { createDeploymentConnectionReader } from '@/org/deployment-connections'
import { importDeploymentProviders } from '@/org/deployment-import'
import { seedOrgModels } from '@/org/seed-models'
import { createOrgMemberRoutes } from '@/org/member-routes'
import { createUniversalProxyRoutes } from '@/proxy/routes'
import { createUniversalProxyWsRoutes } from '@/proxy/ws'
import { createObservabilityRecorder } from '@/proxy/observability'
import { createSearchRoutes } from '@/api/search'
import { createPreviewRoutes } from '@/api/preview'
import { createPostHogRoutes } from '@/posthog/routes'
import { createProToolsRoutes } from '@/pro/routes'
import { createTinfoilKeepWarm } from '@/tinfoil/keep-warm'
import { createTinfoilRoutes } from '@/tinfoil/routes'
import { createWaitlistRoutes } from '@/waitlist/routes'
import { createAccountRoutes } from '@/api/account'
import { createAgentsRoutes } from '@/agents'
import { createHaystackRoutes } from '@/haystack'
import { assertHostedAgentProvider, createHostedAgentRoutes } from '@/hosted-agent/routes'
import { createConfigRoutes } from '@/api/config'
import { createBrandingAssets, noBrandingAssets } from '@/branding/assets'
import { createSafeFetch } from '@/utils/url-validation'
import { createEncryptionRoutes } from '@/api/encryption'
import { createDeviceApprovalSessionRoutes } from '@/api/device-approval-sessions'
import { createMiniAppRoutes } from '@/api/mini-apps'
import { createPowerSyncRoutes } from '@/api/powersync'
import { createDebugTranscriptsIntakeRoutes, ensureSelfDebugTranscriptClient } from '@/api/debug-transcripts-intake'
import { createDebugTranscriptsRoutes } from '@/api/debug-transcripts'
import type { AppDeps } from '@/types'
import { Elysia } from 'elysia'

/**
 * Create the main Elysia application
 */
export const createApp = async (deps?: AppDeps) => {
  const fetchFn = deps?.fetchFn ?? globalThis.fetch
  const settings = getSettings()

  // Lazily import database to avoid initialization issues in tests/CI
  // where DATABASE_URL might not be set or circular dependencies might occur
  let database = deps?.database
  if (!database) {
    const { db } = await import('@/db/client')
    database = db
  }

  await ensureSelfDebugTranscriptClient(database, settings)
  const app = new Elysia({
    prefix: '/v1',
  })

  if (settings.swaggerEnabled) {
    // Lazy import to avoid loading swagger and its transitive deps in production
    const { swagger } = await import('@elysiajs/swagger')
    app.use(
      swagger({
        documentation: {
          info: {
            title: 'Thunderbolt Backend',
            description: 'Backend for Thunderbolt',
            version: '0.1.0',
          },
        },
      }),
    )
  }

  const { instrumentation } = await import('@/config/instrumentation')
  const configuredApp = instrumentation ? app.use(instrumentation) : app

  const rateLimitSettings = { enabled: settings.rateLimitEnabled }
  const ipRateLimitSettings = { ...rateLimitSettings, trustedProxy: settings.trustedProxy }
  // Public token relays always enforce their limits, even when
  // optional API limits are disabled.
  const alwaysOnIpRateLimitSettings = { ...ipRateLimitSettings, enabled: true }
  const integrationOAuthRateLimit = createIpTierRateLimit(database, alwaysOnIpRateLimitSettings, 'integration-oauth')
  const proRateLimit = createUserTierRateLimit(database, rateLimitSettings, 'pro')
  const inferenceRateLimit = createUserTierRateLimit(database, rateLimitSettings, 'inference')
  // Sizes both the anonymous sign-in bucket and the captcha challenge bucket: every anonymous
  // sign-in needs one challenge, so the two must stay alike.
  const anonymousSignInLimit = {
    max: settings.anonymousSignInRateLimitMax,
    durationSecs: settings.anonymousSignInRateLimitWindowSecs,
  }

  // Create auth plugin with the database instance (tests may inject their own auth)
  const { plugin: betterAuthPlugin, auth: createdAuth } = createBetterAuthPlugin(
    database,
    createAuthPluginIpRateLimit(database, { ...ipRateLimitSettings, anonymousSignIn: anonymousSignInLimit }),
  )
  const auth = deps?.auth ?? createdAuth

  const appLogger = createStandaloneLogger(settings)
  const deploymentConnections = deps?.deploymentConnections ?? createDeploymentConnectionReader(database, appLogger)

  // Build the production observability recorder unless tests injected their own.
  // Proxy events go to Pino + OTel only — not PostHog (proxy traffic is infra
  // plumbing, not product analytics).
  const proxyObservability =
    deps?.proxyObservability ??
    createObservabilityRecorder({
      logger: appLogger,
    })

  return (
    configuredApp
      .use(createCorsMiddleware(settings))
      .use(createHttpLoggingMiddleware(appLogger, settings.trustedProxy))
      .use(createAuditRequestContext())
      .use(createAppVersionMiddleware(settings))
      .use(createErrorHandlingMiddleware())
      // Auth routes (mounted at /api/auth/*)
      .use(betterAuthPlugin)
      .use(
        createCaptchaRoutes({
          provider: createCaptchaProvider(settings, database),
          authAllowAnonymous: settings.authAllowAnonymous,
          createIpRateLimit: () =>
            createIpTierRateLimit(database, ipRateLimitSettings, 'captcha-challenge', anonymousSignInLimit),
        }),
      )
      // Mount route groups
      .use(createMainRoutes(auth, fetchFn))
      .use(createHealthRoutes({ settings, database, deploymentConnections, fetchFn, logger: appLogger }))
      .use(createGoogleAuthRoutes(auth, fetchFn, integrationOAuthRateLimit))
      .use(createMicrosoftAuthRoutes(auth, fetchFn, integrationOAuthRateLimit))
      .use(createOidcConfigRoutes())
      .use(createSsoDesktopCallbackRoutes(settings, fetchFn))
      .use(createSsoRoutes({ settings, database, ipRateLimit: createAuthIpRateLimit(database, ipRateLimitSettings) }))
      .use(createProToolsRoutes(auth, proRateLimit, deploymentConnections, appLogger))
      .use(
        createUniversalProxyRoutes({
          auth,
          fetchFn,
          rateLimit: proRateLimit,
          observability: proxyObservability,
          dnsLookup: deps?.dnsLookup,
          resolveOrgMcp: createOrgMcpProxyResolver(auth, database),
        }),
      )
      .use(
        createTinfoilRoutes({
          auth,
          database,
          deploymentConnections,
          // Keep the route's own transport by default: it reads the HTTP trailers that Bun's `fetch` drops.
          fetchFn: deps?.fetchFn,
          logger: appLogger,
          usageLogger: appLogger,
          rateLimit: proRateLimit,
        }),
      )
      .use(
        createUniversalProxyWsRoutes({
          auth,
          rateLimit: proRateLimit,
          wsFactory: deps?.upstreamWsFactory,
          observability: proxyObservability,
        }),
      )
      .use(
        createSearchRoutes(auth, proRateLimit, {
          exaClient: deps?.searchExaClient,
          deploymentConnections,
          log: appLogger,
        }),
      )
      .use(
        createPreviewRoutes({
          auth,
          fetchFn,
          rateLimit: proRateLimit,
          dnsLookup: deps?.dnsLookup,
          fetchTimeoutMs: deps?.previewFetchTimeoutMs,
        }),
      )
      .use(
        createInferenceRoutes({
          auth,
          database,
          deploymentConnections,
          fetchFn: deps?.fetchFn,
          dnsLookup: deps?.dnsLookup,
          logger: appLogger,
          rateLimit: inferenceRateLimit,
        }),
      )
      .use(
        createHostedAgentRoutes({
          auth,
          database,
          settings,
          deploymentConnections,
          fetchFn: deps?.fetchFn,
          logger: appLogger,
          rateLimit: inferenceRateLimit,
        }),
      )
      .use(createConfigRoutes(settings, deps?.brandingAssets ?? noBrandingAssets, database, auth))
      .use(
        createDebugTranscriptsRoutes({
          auth,
          fetchFn,
          settings,
          rateLimit: createUserTierRateLimit(database, rateLimitSettings, 'debug-transcript'),
        }),
      )
      .use(
        createDebugTranscriptsIntakeRoutes({
          database,
          settings,
          rateLimit: createRateLimitConsumer(database, rateLimitSettings, 'debug-transcript-intake'),
          ipRateLimit: createIpTierRateLimit(database, ipRateLimitSettings, 'debug-transcript-intake'),
        }),
      )
      .use(createPostHogRoutes(fetchFn))
      .use(
        createWaitlistRoutes({
          database,
          auth,
          emailService: deps?.waitlistEmailService,
          cooldownMs: deps?.otpCooldownMs,
          ipRateLimit: createAuthIpRateLimit(database, ipRateLimitSettings),
        }),
      )
      .use(createPowerSyncRoutes(auth, settings, database))
      .use(createMiniAppRoutes(auth, settings))
      .use(createEncryptionRoutes(auth, database, settings))
      .use(createDeviceApprovalSessionRoutes(auth, database))
      .use(createAccountRoutes(auth, settings, database))
      .use(createClientAuditRoutes(auth, database))
      // The admin API itself runs on the admin server (`admin-server.ts`); this only mints its pass.
      .use(settings.adminApiUrl ? createAdminPassRoutes({ auth, database, settings }) : new Elysia())
      .use(createOrgMemberRoutes(auth, database))
      .use(createInvitationRoutes({ database, ipRateLimit: createAuthIpRateLimit(database, ipRateLimitSettings) }))
      .use(createAgentsRoutes(auth))
      .use(
        createHaystackRoutes({
          settings,
          auth,
          database,
          deps: { fetchFn, dnsLookup: deps?.dnsLookup },
        }),
      )
      // No rate limit, as for the pipeline socket: the `pro` bucket can't see a WebSocket handshake (docs/internals/architecture/backend-api-surface.md).
      .use(
        createOrgAgentWsRoutes({
          auth,
          database,
          recordDenial: createOrgResourceDenialRecorder(database),
          deps: { dnsLookup: deps?.dnsLookup },
          logger: appLogger,
        }),
      )
  )
}

/** Commit both rows together so a second worker cannot mistake a fresh install for an upgrade. */
export const initializeOrganization = (
  database: typeof DbType,
  env: Record<string, string | undefined> = process.env,
) =>
  database.transaction(async (tx) => {
    const organization = await ensureImplicitOrganization(tx)
    await seedUsageQuotas(tx, organization, env)
  })

// How long boot waits for the branding downloads; per-request timeouts bound each one.
const brandingStartupWaitMs = 15_000

/**
 * Start the server
 */
const startServer = async () => {
  const settings = getSettings()
  const log = createStandaloneLogger(settings)

  // Set up logging
  log.info('Starting Thunderbolt Server...')
  log.info(
    {
      logLevel: settings.logLevel,
      port: settings.port,
      corsOrigins: getCorsOriginsList(settings),
      nodeEnv: process.env.NODE_ENV,
    },
    'Server configuration',
  )

  try {
    // Run PGLite migrations before creating the app (no-op for Postgres)
    await runMigrations()
    // The access check refuses users without a membership, so the implicit org and the
    // existing users' memberships must exist before the first request.
    const { db: bootDb } = await import('@/db/client')
    await initializeOrganization(bootDb)
    // Seals plaintext rows and rows under a retired key; refuses to boot on a key it cannot open.
    await reencryptStoredSecrets(bootDb, log)
    await ensureEnvSsoConnection(bootDb, settings)
    await importDeploymentProviders(bootDb, settings, log)
    await seedOrgModels(bootDb)
    await assertHostedAgentProvider(bootDb, settings)
    const tinfoilKeepWarm = createTinfoilKeepWarm(bootDb, { logger: log })

    // Downloads the operator's fonts and logos before the server takes traffic, so
    // a pod that joins a rolling deploy serves them from its first /config: a
    // client fetches /config once per launch and caches it. The wait is capped,
    // and a download still running (or failed, and retrying) lands later.
    // Started here rather than in createApp, so apps built by tests never fetch.
    const brandingAssets = createBrandingAssets(settings.branding, {
      fetchFn: createSafeFetch(globalThis.fetch, undefined, { httpsOnly: true }),
      logger: log,
    })
    if (!(await brandingAssets.loadWithin(brandingStartupWaitMs))) {
      log.warn(
        { waitedMs: brandingStartupWaitMs },
        'Branding downloads still running; starting without them, they appear in /config once they land',
      )
    }

    const app = await createApp({ brandingAssets })

    // Periodically purge expired/consumed E2EE challenge nonces (plan Track A A7), expired
    // solved captcha challenges and idle anonymous users, and resume SCIM connection retirements
    // a restart interrupted. There is no cron infra, so a startup
    // sweep plus an hourly interval keeps these tables bounded (nonces have a ~5-minute TTL,
    // captcha challenges ALTCHA_TTL_SECS, anonymous users ANONYMOUS_USER_IDLE_DAYS). The db is
    // lazily imported to preserve the "no db init at module load" invariant that keeps tests/CI
    // clean.
    const { db: sweepDb } = await import('@/db/client')
    const scimRetirementAuth = createAuth(sweepDb)
    const sweepExpiredRows = async () => {
      try {
        await deleteExpiredOrConsumedNonces(sweepDb)
      } catch (err) {
        log.error({ err }, 'Failed to sweep expired challenge nonces')
      }
      try {
        await deleteExpiredCaptchaChallenges(sweepDb)
      } catch (err) {
        log.error({ err }, 'Failed to sweep expired captcha challenges')
      }
      await sweepIdleAnonymousUsers(sweepDb, settings, log)
      try {
        await deleteEnvelopesOfRevokedDevices(sweepDb)
      } catch (err) {
        log.error({ err }, 'Failed to sweep envelopes of revoked devices')
      }
      try {
        await resumeScimRetirements(scimRetirementAuth)
      } catch (err) {
        log.error({ err }, 'Failed to resume SCIM connection retirements')
      }
      try {
        // Seals plaintext that an instance of the previous release wrote during a rolling deploy.
        await reencryptStoredSecrets(sweepDb, log)
      } catch (err) {
        log.error({ err }, 'Failed to re-encrypt stored secrets')
      }
    }
    void sweepExpiredRows()
    const sweepTimer = setInterval(() => void sweepExpiredRows(), 60 * 60 * 1000)

    const hostname = listenHostname()

    app.listen(
      {
        hostname,
        port: settings.port,
        reusePort: process.env.NODE_ENV === 'production',
        idleTimeout: serverIdleTimeoutSecs,
      },
      () => {
        log.info(
          {
            hostname,
            port: settings.port,
            url: `http://localhost:${settings.port}/v1`,
          },
          '🦊 Elysia server started',
        )
        void tinfoilKeepWarm.start()

        if (settings.swaggerEnabled) {
          log.info(
            {
              swaggerUrl: `http://localhost:${settings.port}/v1/swagger`,
            },
            '📚 Swagger documentation available',
          )
        }
      },
    )

    // Graceful shutdown
    const shutDown = async (signal: 'SIGINT' | 'SIGTERM') => {
      tinfoilKeepWarm.stop()
      clearInterval(sweepTimer)
      log.info(`Received ${signal}, shutting down gracefully...`)
      // The managed requests still running die with the process before their usage arrives.
      try {
        await releaseOpenHolds(sweepDb)
      } catch (err) {
        log.error({ err }, 'Failed to release open inference holds')
      }
      process.exit(0)
    }
    process.on('SIGINT', () => shutDown('SIGINT'))
    process.on('SIGTERM', () => shutDown('SIGTERM'))
  } catch (error) {
    log.error({ err: error }, 'Failed to start server')
    process.exit(1)
  }
}

// Start the server if this file is run directly
if (import.meta.main) {
  startServer()
}

export { startServer }
