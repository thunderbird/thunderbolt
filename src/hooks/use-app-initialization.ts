/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { fetchConfig } from '@/api/config'
import { type AppConfig, useConfigStore } from '@/api/config-store'
import type { HttpClient } from '@/contexts'
import { getSettings, hasCurrentDefaultsVersions } from '@/dal'
import { getAuthToken } from '@/lib/auth-token'
import { Database, getCurrentDatabase, setDatabase } from '@/db/database'
import { startKeyRequestResponder } from '@/db/encryption'
import { ensureSessionBound, ensureV2Encryption, refreshAK, stageKeyring } from '@/services/encryption'
import { fetchEncryptionMetadata } from '@/api/encryption'
import { getKeyPair } from '@/crypto'
import { dispatchE2eeProvisioningSettled } from '@/hooks/use-e2ee-ready'
import { dispatchMigrationRecoveryKey } from '@/hooks/use-migration-recovery-key'
import type { AnyDrizzleDatabase, InitialSyncOutcome } from '@/db/database-interface'
import { getPowerSyncInstance, resumeSync } from '@/db/powersync/sync-state'
import { createSearchIndex } from '@/search/fts-setup'
import { getLocalSetting, isCurrentServer } from '@/stores/local-settings-store'
import { createHandleError } from '@/lib/error-utils'
import { createAppDir, resetAppDir, runAppStorageOperation } from '@/lib/fs'
import { isSsoMode } from '@/lib/auth-mode'
import { createAuthenticatedClient } from '@/lib/http'
import { clearStagedExports } from '@/lib/save-sink'
import { beginInitRun, getInitRun, getInitTimingPayload, recordInitStep } from '@/lib/init-timing'
import { pickModelsDefaults } from '@/lib/pick-defaults'
import { getDatabasePath, getDatabaseType, getPlatform, isIndexedDbAvailable, isTauri } from '@/lib/platform'
import { initPosthog, trackError, trackEvent } from '@/lib/posthog'
import { withTimeout } from '@/lib/timeout'
import { normalizeBackendUrl } from '@/lib/url-utils'
import { runDataMigrations } from '@/lib/data-migrations'
import { openLocalData } from '@/lib/local-data-owner'
import { applyDeferredOnboardedMark } from '@/lib/returning-user-onboarding'
import { reconcileDefaults, versionMarkerKeys, type VersionMarkerKey } from '@/lib/reconcile-defaults'
import { defaultModelProfilesVersion } from '@/defaults/model-profiles'
import { defaultSettingsVersion } from '@/defaults/settings'
import { defaultSkillsVersion } from '@/defaults/skills'
import { defaultTasksVersion } from '@/defaults/tasks'
import { TrayManager } from '@/lib/tray'
import type { InitData } from '@/types'
import type { HandleResult } from '@/types/handle-errors'
import type { PostHog } from 'posthog-js'
import { sql } from 'drizzle-orm'
import { useCallback, useEffect, useRef, useState } from 'react'
import { afterPaint } from '@/lib/after-paint'
import { observeDbReadiness, reportDbDiagnostic } from './db-diagnostic'

/**
 * Wider outcome type reported in the `app_init_timing` PostHog event. Callers
 * of `waitForInitialSync` see the primitive `InitialSyncOutcome`; the init
 * orchestration additionally reports `'skipped_returning'` when the
 * returning-boot fast path bypassed the wait.
 */
export type InitTimingSyncOutcome = InitialSyncOutcome | 'skipped_returning'

type SyncGate = { waitForInitialSync(): Promise<InitialSyncOutcome> }

/** Whether an initial-sync outcome leaves the local rows a trustworthy view of the account. */
export const isSyncCompleted = (outcome: InitialSyncOutcome) => outcome === 'synced' || outcome === 'disabled'

/**
 * Resolves the step-3 sync-gate outcome. On the fast path (returning boot +
 * sync enabled) it fires `waitForInitialSync` in the background and returns
 * `'skipped_returning'` + `initialSyncCompleted: false` synchronously so
 * reconcile's version-gate stays closed against unsynced cloud state; on
 * every other path it awaits the outcome and derives `initialSyncCompleted`.
 * `syncSettled` resolves to the same flag once the sync has finished, for work
 * that can wait for it.
 *
 * Exported so the branch can be unit-tested directly — the containing hook
 * body isn't easily observable, and the two branches diverge on both return
 * value and side effect (does the caller await or not).
 */
export const resolveInitialSyncStep = async (
  database: SyncGate,
  canSkipSyncWait: boolean,
): Promise<{
  initialSyncOutcome: InitTimingSyncOutcome
  initialSyncCompleted: boolean
  syncSettled: Promise<boolean>
}> => {
  if (canSkipSyncWait) {
    const syncSettled = (async () => {
      try {
        return isSyncCompleted(await database.waitForInitialSync())
      } catch (error) {
        console.warn('[init] Background waitForInitialSync failed:', error)
        return false
      }
    })()
    return { initialSyncOutcome: 'skipped_returning', initialSyncCompleted: false, syncSettled }
  }
  const outcome = await database.waitForInitialSync()
  const initialSyncCompleted = isSyncCompleted(outcome)
  return { initialSyncOutcome: outcome, initialSyncCompleted, syncSettled: Promise.resolve(initialSyncCompleted) }
}

const createAppDirectory = async (): Promise<string> => {
  return await createAppDir()
}

const initializeDatabase = async (appDirPath: string): Promise<{ db: AnyDrizzleDatabase; database: Database }> => {
  const existing = getCurrentDatabase()
  if (existing?.isInitialized) {
    return { db: existing.db, database: existing }
  }

  const databaseType = await getDatabaseType()
  const dbPath = await getDatabasePath(appDirPath, await openLocalData())

  const database = existing ?? new Database()
  // Keep the owner registered even if opening fails, so Retry/Reset can retire partial resources.
  setDatabase(database)
  const db = await database.initialize({ type: databaseType, path: dbPath })
  return { db, database }
}

/**
 * Ceiling for the first database query. Generous: the work behind it is a WASM
 * compile plus a storage open, which is sub-second on a warm profile but can be
 * seconds on a cold one, so this is a stuck-detector rather than a perf budget.
 */
export const dbReadyTimeoutMs = 30_000

/** Offline session binding must not hold local storage ownership indefinitely. */
export const sessionBindingTimeoutMs = 10_000

/** How long a boot with no cached models waits for the first `/config` answer. */
export const configFirstLaunchTimeoutMs = 5_000

/**
 * Applies the models of a `/config` answer that arrived after reconcile ran, when
 * its version differs from the one reconciled, so an admin's change lands without
 * waiting for the next launch. It waits for the initial sync, so a returning boot
 * that skipped that wait still applies them once the account's rows are in.
 */
const reconcileFetchedModels = async (
  configFetch: Promise<AppConfig | null>,
  db: AnyDrizzleDatabase,
  reconciledVersion: number | undefined,
  syncSettled: Promise<boolean>,
) => {
  const fetched = pickModelsDefaults((await configFetch)?.defaults?.models)
  if (!fetched || fetched.version === reconciledVersion) {
    return
  }
  await reconcileDefaults(db, { models: fetched, initialSyncCompleted: await syncSettled })
}

export type DatabaseReadyResult =
  | { outcome: 'ready' }
  | { outcome: 'timed_out' }
  | { outcome: 'failed'; error: unknown }

/**
 * Resolve the database's first query with a bound, so a database that never
 * opens reports instead of hanging. Never rejects: a query failure is returned
 * as `{ outcome: 'failed', error }` so the caller can surface the original
 * error (stack trace included) on the error screen and in tracking.
 */
export const waitForDatabaseReady = async (
  db: Pick<AnyDrizzleDatabase, 'get'>,
  timeoutMs: number = dbReadyTimeoutMs,
): Promise<DatabaseReadyResult> => {
  const firstQuery = (async (): Promise<DatabaseReadyResult> => {
    try {
      await db.get(sql`select 1`)
      return { outcome: 'ready' }
    } catch (error) {
      return { outcome: 'failed', error }
    }
  })()
  return (await withTimeout(firstQuery, timeoutMs, 'waitForDatabaseReady')) ?? { outcome: 'timed_out' }
}

const initializePostHog = async (httpClient?: HttpClient): Promise<PostHog | null> => {
  const result = await initPosthog(httpClient)
  return result.success ? result.data : null
}

/**
 * WS6 — run the idempotent v1→v2 migrator/follower check once at init, on the
 * main thread (the only place with an authenticated client). Fire-and-forget:
 * it must never block or fail boot. On a successful seamless migration it
 * surfaces the NEW recovery phrase through the global dialog; every other
 * outcome (`followed`/`already-v2`/`awaiting-approval`/`not-applicable`) needs
 * no init-time UI — awaiting-approval is handled by the sync-setup wizard.
 *
 * Gated on a pre-existing device key pair so it only runs for returning devices
 * (the seamless migrate/follow cases); brand-new devices set up through the
 * sync wizard, which drives `ensureV2Encryption` itself.
 */
export const runEncryptionInit = async (client: HttpClient): Promise<void> => {
  try {
    const keyPair = await getKeyPair()
    if (!keyPair) {
      return
    }
    const result = await ensureV2Encryption(client)
    if (result.outcome === 'migrated') {
      dispatchMigrationRecoveryKey(result.recoveryKey)
    }
  } catch (error) {
    console.warn('[init] E2EE migration/follow check failed:', error)
  } finally {
    // In `finally`, and unconditionally: "settled" means this device's
    // encryption state is now decided, which is equally true of the no-keypair
    // return and of a failure. A settings page mounted while this was still
    // running read `false` and, before `useE2eeReady` became a query, kept it
    // forever.
    dispatchE2eeProvisioningSettled()
    // A device that held no keyring skipped the sync connect at boot, and a follow
    // can store keys and still fail on a later step, so resume on every outcome. A no-op when
    // sync is off, already connected, or this device is still keyless.
    void resumeSync()
  }
}

const time = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  const initRun = getInitRun()
  const startedAt = performance.now()
  try {
    return await fn()
  } finally {
    const durationMs = performance.now() - startedAt
    recordInitStep(label, durationMs, initRun)
    console.info(`[init] ${label}: ${Math.round(durationMs)}ms`)
  }
}

/** Keep boot usable if the platform cannot create its native tray. */
const initializeTraySafely = async (): Promise<void> => {
  try {
    await time('step7_initialize_tray', () => TrayManager.initIfSupported())
  } catch (error) {
    console.warn('Failed to initialize tray, continuing without tray support:', error)
    const trayError = createHandleError('TRAY_INIT_FAILED', 'Failed to initialize tray', error)
    trackError(trayError, { initialization_step: 'tray' })
  }
}

/** Step 8 wrapper: never throws — falls back to a null PostHog client on failure. */
const initializePostHogSafely = async (httpClient: HttpClient): Promise<PostHog | null> => {
  try {
    return await time('step8_initialize_posthog', () =>
      initializePostHog(getLocalSetting('cloudUrl') ? httpClient : undefined),
    )
  } catch (error) {
    console.warn('Unexpected error during PostHog initialization:', error)
    return null
  }
}

type CoreInitialization = {
  initData: InitData
  timing: Record<string, unknown>
  startedAt: number
}

const executeInitializationSteps = async (httpClient?: HttpClient): Promise<HandleResult<CoreInitialization>> => {
  beginInitRun()
  const totalStartedAt = performance.now()
  console.info('[init] start')

  // Step 0: `/config` fetch, with the session attached so the backend ships the
  // models this caller may use (it starts once the client below exists). On success `fetchConfig` hydrates
  // `useConfigStore` (persisted to localStorage), so returning boots read the
  // last-known lineup synchronously and never wait for it. Only a boot with no
  // cached models awaits it (see the models probe below). Reconcile's version
  // gate no-ops any payload that isn't strictly newer than the stored marker.
  //
  // `.catch` consumes the promise so it can't float unhandled — `fetchConfig`
  // swallows errors internally today, but this guards the invariant against
  // future changes. `step0_fetch_config_ms` still appears in the timing
  // payload whenever the fetch completes before `trackEvent` fires; on
  // returning boots where init finishes quickly it may be absent, which is
  // the acceptable trade for not blocking every refresh on the network.
  const selectedServer = getLocalSetting('cloudUrl')
  const cloudUrl = normalizeBackendUrl(selectedServer)
  // Step 6: HTTP client initialization (use provided client or create one). Built
  // first because the `/config` fetch below sends its session.
  let client: HttpClient

  if (httpClient) {
    client = httpClient
  } else {
    try {
      client = await time('step6_create_http_client', async () =>
        createAuthenticatedClient(cloudUrl, getAuthToken, {
          credentials: isSsoMode() ? 'include' : undefined,
          isCurrent: () => isCurrentServer(selectedServer),
        }),
      )
    } catch (error) {
      console.error('Failed to initialize HTTP client:', error)
      const httpClientError = createHandleError('HTTP_CLIENT_INIT_FAILED', 'Failed to initialize HTTP client', error)
      trackError(httpClientError, { initialization_step: 'http_client' })
      return {
        success: false,
        error: httpClientError,
      }
    }
  }

  const configFetch = time('step0_fetch_config', () => fetchConfig(selectedServer, client)).catch((error) => {
    console.warn('[init] /config fetch failed:', error)
    return null
  })

  // Step 0.5: Storage pre-flight. IndexedDB is required by both the local
  // PowerSync VFS (web) and the E2EE key store (all platforms). iOS Lockdown
  // Mode disables it, which would otherwise hang the app on the loading spinner
  // — detect it before the DB steps and surface a friendly screen. Kicked off
  // after the config fetch so the network request overlaps the probe.
  const storageAvailable = await time('step0_5_storage_check', () => isIndexedDbAvailable())
  if (!storageAvailable) {
    const storageError = createHandleError('STORAGE_UNAVAILABLE', 'Storage (IndexedDB) is unavailable')
    trackError(storageError, { initialization_step: 'storage_check' })
    return { success: false, error: storageError }
  }

  // Binding can run alongside local storage setup. Sync credentials require it,
  // so starting only after the initial-sync wait creates a startup dependency cycle.
  const sessionBinding = time('step6a_bind_session', async () => {
    if (!cloudUrl) {
      return
    }
    try {
      await ensureSessionBound(client)
    } catch (error) {
      console.warn('[init] session binding failed:', error)
    }
  })

  // Step 1: App directory creation
  let appDirPath: string
  try {
    appDirPath = await time('step1_create_app_dir', () => createAppDirectory())
  } catch (error) {
    console.error('Failed to create app directory:', error)
    const appDirError = createHandleError('APP_DIR_CREATION_FAILED', 'Failed to create app directory', error)
    trackError(appDirError, { initialization_step: 'app_directory' })
    return {
      success: false,
      error: appDirError,
    }
  }

  // Step 2: Database initialization
  let db: AnyDrizzleDatabase
  let database: Database
  try {
    const result = await time('step2_initialize_database', () => initializeDatabase(appDirPath))
    db = result.db
    database = result.database
  } catch (error) {
    console.error('Failed to initialize database:', error)
    const dbError = createHandleError('DATABASE_INIT_FAILED', 'Failed to initialize database', error)
    trackError(dbError, { initialization_step: 'database_init' })
    return {
      success: false,
      error: dbError,
    }
  }

  // Step 2b: Trivial first query. PowerSync defers its heavy ready gate (WASM
  // compile, OPFS open, schema replace) to the first query — absorb it here so
  // step4 measures only the reconcile work itself.
  //
  // Bounded on purpose. This is where a locked or unusable local database
  // actually surfaces, and `createAppDir` cannot catch it first: on web it just
  // returns the virtual path 'app-data' without touching OPFS, and the step0_5
  // probe only opens IndexedDB. An unbounded await here renders the loading
  // spinner forever, which looks identical to a slow network and hides the one
  // remedy that works — clearing the local database, which the error screen
  // offers. Reported as DATABASE_INIT_FAILED so the user gets that affordance.
  observeDbReadiness()
  reportDbDiagnostic('query', 'pending')
  const dbReady = await time('step2b_db_ready', () => waitForDatabaseReady(db))
  reportDbDiagnostic(
    'query',
    dbReady.outcome === 'failed' ? 'rejected' : dbReady.outcome,
    dbReady.outcome === 'failed' && dbReady.error instanceof Error ? dbReady.error : undefined,
  )
  if (dbReady.outcome !== 'ready') {
    console.error('Database did not become ready:', dbReady)
    const dbReadyError = createHandleError(
      'DATABASE_INIT_FAILED',
      dbReady.outcome === 'timed_out'
        ? `Database did not become ready within ${dbReadyTimeoutMs / 1000}s`
        : 'Database failed its first query',
      dbReady.outcome === 'failed' ? dbReady.error : undefined,
    )
    trackError(dbReadyError, { initialization_step: 'db_ready', outcome: dbReady.outcome })
    return { success: false, error: dbReadyError }
  }

  // Step 2d: Build the unified full-text search index. Idempotent —
  // rebuilds only when missing or the schema version bumped. Runs against the
  // raw SQLite handle, which only PowerSync exposes; other backends (e.g.
  // bun-sqlite in tests) return null here and skip it. Non-critical: a failed
  // build must never block boot, so it logs and continues.
  const powerSyncInstance = getPowerSyncInstance()
  if (powerSyncInstance) {
    try {
      await time('step2d_build_search_index', () => createSearchIndex(powerSyncInstance))
    } catch (error) {
      console.warn('[init] Failed to build search index:', error)
    }
  }

  // Complete binding before trust requests or the mounted session observer run.
  // If this attempt fails, that observer can retry after the local app mounts.
  await withTimeout(sessionBinding, sessionBindingTimeoutMs, 'bindSessionDuringBoot')
  if (cloudUrl) {
    startKeyRequestResponder({
      stageKeyring: () => stageKeyring(client),
      refreshAK: () => refreshAK(client),
      fetchMetadata: () => fetchEncryptionMetadata(client),
    })
  }

  // A boot with no cached models (fresh install) waits for the in-flight
  // `/config` fetch, bounded, so the lineup is on first paint. Returning boots
  // read the persisted cache and never wait.
  if (!useConfigStore.getState().config.defaults?.models) {
    await time('step2c_await_first_config', () =>
      withTimeout(configFetch, configFirstLaunchTimeoutMs, 'fetchFirstConfig'),
    )
  }
  // `pickModelsDefaults` returns the cached payload or null; reconcile at step
  // 4 and the returning-boot probe below must see the same value.
  const modelsDefaults = pickModelsDefaults(useConfigStore.getState().config.defaults?.models)

  // Step 2c: Returning-boot detection via `hasCurrentDefaultsVersions`.
  // Every `defaults_version.*` marker must exist AND meet-or-exceed the
  // version reconcile would pick this boot — that's the bundled version
  // for tasks/skills/settings and the cached `/config` payload's version
  // for models. This is stricter than a "marker exists" probe on purpose:
  // a client upgrade that bumped any bundled version OR a fresh models
  // payload needs the fresh-await path so reconcile can apply it. Nothing
  // re-runs reconcile when the background `waitForInitialSync()` later
  // resolves, so an outstanding bump on the fast path would be stranded
  // forever.
  //
  // When every marker meets its target: skipping is safe. Reconcile still
  // runs at step 4 and correctly advances the marker on the fresh-await
  // path even for existing-user upgrades where rows already hash to target
  // (see `everyBundleRowAtTarget` in `reconcileDefaultsForTable`).
  const defaultsTargets: Partial<Record<VersionMarkerKey, number>> = {
    ...(modelsDefaults && {
      [versionMarkerKeys.models]: modelsDefaults.version,
      [versionMarkerKeys.modelProfiles]: defaultModelProfilesVersion,
    }),
    [versionMarkerKeys.tasks]: defaultTasksVersion,
    [versionMarkerKeys.skills]: defaultSkillsVersion,
    [versionMarkerKeys.settings]: defaultSettingsVersion,
  }
  const bundleVersionsCurrent = await time('step2c_returning_boot_probe', () =>
    hasCurrentDefaultsVersions(db, defaultsTargets),
  )

  // Step 3: Wait for PowerSync initial sync only when sync is
  // enabled and the current bundle versions have not been applied. Returning
  // boots on sync-enabled, up-to-date devices kick off the sync fire-and-
  // forget so the engine still warms up and background updates land as they
  // arrive, then feed `initialSyncCompleted: false` to reconcile so the
  // version-gate stays closed against unsynced cloud state.
  //
  // Sync-disabled devices ALWAYS take the fresh path: `waitForInitialSync`
  // returns `'disabled'` immediately (zero wait), which sets
  // `initialSyncCompleted=true` and lets reconcile freely apply bundle
  // updates — the only way a standalone device ever picks up new defaults
  // from a client upgrade. Taking the returning-boot skip here would force
  // `initialSyncCompleted=false` and freeze standalone users on their
  // current defaults forever.
  //
  // `waitForInitialSync` never rejects (best-effort with internal timeout);
  // the `.catch` guards against that policy weakening.
  //
  // The outcome ('synced' / 'timed_out' / 'failed' / 'disabled' /
  // 'skipped_returning') is reported in the app_init_timing event below.
  const canSkipSyncWait = bundleVersionsCurrent && !!cloudUrl && getLocalSetting('syncEnabled')
  const { initialSyncOutcome, initialSyncCompleted, syncSettled } = await time('step3_wait_for_initial_sync', () =>
    resolveInitialSyncStep(database, canSkipSyncWait),
  )

  // Step 4: Reconcile defaults (uses `modelsDefaults` picked above step 2c
  // so both the returning-boot probe and reconcile see the same payload).
  try {
    await time('step4_reconcile_defaults', () =>
      reconcileDefaults(db, { models: modelsDefaults, initialSyncCompleted }),
    )
  } catch (error) {
    console.error('Failed to reconcile default settings:', error)
    const reconcileError = createHandleError('RECONCILE_DEFAULTS_FAILED', 'Failed to reconcile default settings', error)
    trackError(reconcileError, { initialization_step: 'reconcile_defaults' })
    return {
      success: false,
      error: reconcileError,
    }
  }

  // Step 4b: Run data migrations. Sits *after* reconcileDefaults so any
  // newly-seeded defaults (e.g. the daily-brief skill) are present when a
  // migration checks for slug collisions. The runner swallows per-migration
  // failures itself (logging each one), so it never throws and never blocks
  // initialization — each migration retries on the next launch.
  await time('step4b_run_data_migrations', () => runDataMigrations(db))
  reconcileFetchedModels(configFetch, db, modelsDefaults?.version, syncSettled).catch((error) => {
    console.warn('[init] reconciling the fetched models failed:', error)
  })
  // After reconcile, which seeds the `false` this overwrites.
  await applyDeferredOnboardedMark(db)

  // Include the sidebar preference so mounting the layout doesn't add another
  // database round trip before the chat can start hydrating.
  const { experimentalFeatureTasks, experimentalFeatureVoice, sidebarState } = await time('step5_get_settings', () =>
    getSettings(db, {
      experimental_feature_tasks: false,
      experimental_feature_voice: false,
      sidebar_state: true,
    }),
  )

  // Run the migration/follower check after local data preparation. Session binding
  // and the key responder already started before the initial-sync gate.
  if (cloudUrl) {
    runEncryptionInit(client).catch((error) => {
      console.warn('[init] runEncryptionInit failed:', error)
    })
  } else {
    dispatchE2eeProvisioningSettled()
  }

  // Snapshot blocking work before analytics attaches so its completion cannot
  // move the core-ready milestone.
  const initTimingPayload = {
    ...getInitTimingPayload(),
    initial_sync_outcome: initialSyncOutcome,
    init_path: canSkipSyncWait ? ('returning' as const) : ('fresh' as const),
    sync_enabled: getLocalSetting('syncEnabled'),
    platform: getPlatform(),
  }

  return {
    success: true,
    data: {
      startedAt: totalStartedAt,
      timing: initTimingPayload,
      initData: {
        db,
        cloudUrl,
        experimentalFeatureTasks,
        experimentalFeatureVoice,
        sidebarOpen: sidebarState,
        posthogClient: undefined,
        httpClient: client,
      },
    },
  }
}

/** Opens the local app once native window handling is ready, then attaches analytics. */
export const useAppInitialization = (httpClient?: HttpClient) => {
  // No result means loading; completed runs contain either data or an error.
  const [state, setState] = useState<HandleResult<InitData>>()
  const run = useRef(0)
  const cancelAnalytics = useRef<(() => void) | undefined>(undefined)

  const cancelInitialization = useCallback(() => {
    ++run.current
    cancelAnalytics.current?.()
  }, [])

  const initialize = useCallback(async () => {
    cancelInitialization()
    const currentRun = run.current
    const isCurrent = () => run.current === currentRun
    setState(undefined)
    try {
      const result = await runAppStorageOperation(async () =>
        isCurrent() ? executeInitializationSteps(httpClient) : undefined,
      )
      if (!isCurrent() || !result) {
        return
      }
      if (!result.success) {
        setState(result)
        return
      }
      const core = result.data
      // Native readiness gates rendering, but owns no database files and must not block reset.
      await initializeTraySafely()
      if (!isCurrent()) {
        return
      }
      const { initData } = core
      const initCoreMs = Math.round(performance.now() - core.startedAt)
      const timing = { ...core.timing, ...getInitTimingPayload(), init_core_ms: initCoreMs }
      console.info(`[init] complete (total ${initCoreMs}ms)`)
      performance.mark('thunderbolt:core-ready')
      setState({ success: true, data: initData })
      if (!isTauri()) {
        clearStagedExports().catch((error: unknown) => console.error('Failed to clear staged exports:', error))
      }
      cancelAnalytics.current = afterPaint(async () => {
        const posthogClient = await initializePostHogSafely(initData.httpClient)
        if (!isCurrent()) {
          return
        }
        setState((previous) =>
          previous?.success ? { success: true, data: { ...previous.data, posthogClient } } : previous,
        )
        trackEvent('app_init_timing', {
          ...timing,
          ...getInitTimingPayload(),
          init_total_ms: Math.round(performance.now() - core.startedAt),
        })
      })
    } catch (error) {
      if (!isCurrent()) {
        return
      }
      console.error('Failed to initialize app:', error)
      const initError = createHandleError('UNKNOWN_ERROR', 'Failed to initialize app', error)
      trackError(initError, { initialization_step: 'uncaught' })
      setState({ success: false, error: initError })
    }
  }, [httpClient, cancelInitialization])

  const clearDatabase = useCallback(async () => {
    cancelInitialization()
    const currentRun = run.current
    setState(undefined)
    try {
      await resetAppDir()
      if (run.current === currentRun) {
        await initialize()
      }
    } catch (error) {
      if (run.current === currentRun) {
        setState({
          success: false,
          error: createHandleError('DATABASE_INIT_FAILED', 'Failed to clear database', error),
        })
      }
    }
  }, [initialize, cancelInitialization])

  useEffect(() => {
    void initialize()
    return cancelInitialization
  }, [initialize, cancelInitialization])

  return {
    initData: state?.success ? state.data : undefined,
    initError: state && !state.success ? state.error : undefined,
    isInitializing: state === undefined,
    retry: initialize,
    clearDatabase,
  }
}
