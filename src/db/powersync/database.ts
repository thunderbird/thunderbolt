/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getLocalSetting } from '@/stores/local-settings-store'
import { appVersionUnsupported } from '@/lib/app-version-unsupported'
import { isAppVersionUnsupported } from '@/lib/app-version'
import type { CommonPowerSyncDatabase } from '@powersync/common'
import { SyncStreamConnectionMethod, WASQLiteVFS } from '@powersync/web'
import type { PowerSyncDatabase, WebPowerSyncDatabaseOptions } from '@powersync/web'
import { wrapPowerSyncWithDrizzle } from '@powersync/drizzle-driver'
import type { DatabaseInterface, AnyDrizzleDatabase, InitialSyncOutcome } from '../database-interface'
import { isSyncEnabled } from './sync-state'
import {
  announcesStoredKeys,
  createBroadcastKeysSyncChannel,
  hasAccountKey,
  type OwnedKeysSyncChannel,
} from '@/db/encryption'
import { bindCredentialDestinations } from '@/dal/credential-destinations'
import { getDeviceId } from '@/lib/auth-token'
import { AppSchema, drizzleSchema } from './schema'
import { ThunderboltConnector } from './connector'
import { deleteIndexedDbDatabase, getPlatform, getWebBrowser, hasIndexedDbDatabase, hasOpfsFile } from '@/lib/platform'
import { ThunderboltPowerSyncDatabase } from './ThunderboltPowerSyncDatabase'
import {
  getMsSinceLastDownload,
  sanitizeErrorForTracking,
  startSyncStatusListener,
  stopSyncStatusListener,
  trackSyncEvent,
} from './sync-tracker'

/** PowerSync config: default (Chrome/Edge/Firefox web) vs safari-tauri (Safari web, Tauri) */
export type PowerSyncDatabaseConfig = 'default' | 'safari-tauri'

/**
 * Determines which PowerSync database config to use based on platform and browser.
 * - default: Non-Safari web — PowerSync's default setup works well.
 * - safari-tauri: Safari web or Tauri — OPFSCoopSyncVFS in dedicated DB and sync workers.
 */
export const getPowerSyncDatabaseConfig = (
  platform: ReturnType<typeof getPlatform> = getPlatform(),
  browser: ReturnType<typeof getWebBrowser> = getWebBrowser(),
): PowerSyncDatabaseConfig => {
  const isWeb = platform === 'web'
  const isSafari = browser === 'safari'
  if (isWeb && !isSafari) {
    return 'default'
  }
  return 'safari-tauri'
}

/** Max time to wait for initial sync before continuing (e.g. when network is down) */
const initialSyncTimeoutMs = 10_000

/**
 * Sync stream priority we block app init on. Covers `user_essentials` (settings, models,
 * provider_connections, model_profiles, devices, chat_threads, projects) and `device_self` in
 * `powersync-service/config/config.yaml`. The lower-priority `user_data` stream (tasks, etc.) and
 * `user_messages` stream (chat_messages) stream in the background after the app is interactive.
 *
 * `device_self` is here so priority 1 is never empty: a revoked device loses every other
 * stream, and that one row is how it learns it was revoked.
 *
 * Falls back to global `hasSynced` if the deployed sync config doesn't declare priorities
 * (see `SyncStatus.statusForPriority`).
 */
const initialSyncPriority = 1

/**
 * Resolve once this device's own row is in the local `devices` table.
 *
 * The account streams are gated on that row, so until it reaches the sync service a
 * just-trusted device gets a priority-1 checkpoint that is complete but empty. The row
 * arrives through `device_self` at the same moment the gated streams unlock.
 * @internal Exported for testing
 */
export const waitForOwnDeviceRow = async (powerSync: CommonPowerSyncDatabase, signal: AbortSignal): Promise<void> => {
  for await (const result of powerSync.watch('SELECT 1 FROM devices WHERE id = ?', [getDeviceId()], { signal })) {
    if (result.array.length) {
      return
    }
  }
}

/** Without OPFS `getDatabasePath` returns the bare filename, unique to its slot. */
const isWithoutOpfs = (path: string) => !path.includes('/')

/** The database filename PowerSync opens: the OPFS file, or the IndexedDB database name. */
const toDbFilename = (path: string) => (path.includes('/') ? path.split('/').pop() || 'thunderbolt.db' : path)

/**
 * Whether the database falls back to IndexedDB without OPFS, so data left on the device outlives
 * the tabs and launches that held it. Elsewhere it falls back to memory.
 */
const hasIndexedDbFallback = (config: PowerSyncDatabaseConfig, platform: ReturnType<typeof getPlatform>) =>
  // For Tauri Linux when WebKitGTK does not expose OPFS; Apple WebKit keeps memory, where IDBBatchAtomicVFS overflowed the stack.
  config === 'default' || platform === 'linux'

/**
 * OPFS when usable, except on a device with an IndexedDB fallback whose data already lives in
 * IndexedDB: it stays there, so switching never drops local-only rows or queued uploads, until a
 * reset leaves an OPFS database file behind (`resetAppDir`).
 * @internal Exported for testing
 */
export const shouldUseOpfs = async (
  path: string,
  config: PowerSyncDatabaseConfig,
  storage: { opfsRoot?: Pick<FileSystemDirectoryHandle, 'getFileHandle'>; idb?: Pick<IDBFactory, 'databases'> } = {},
  platform: ReturnType<typeof getPlatform> = getPlatform(),
): Promise<boolean> => {
  if (isWithoutOpfs(path)) {
    return false
  }
  const dbFilename = toDbFilename(path)
  if (!hasIndexedDbFallback(config, platform) || (await hasOpfsFile(dbFilename, storage.opfsRoot))) {
    return true
  }
  return !(await hasIndexedDbDatabase(dbFilename, storage.idb))
}

/** Without OPFS each slot's database keeps its own name, in IndexedDB or in memory (`hasIndexedDbFallback`). */
const pickVfs = (
  config: PowerSyncDatabaseConfig,
  useOpfs: boolean,
  platform: ReturnType<typeof getPlatform>,
): WASQLiteVFS => {
  if (useOpfs) {
    return WASQLiteVFS.OPFSCoopSyncVFS
  }
  return hasIndexedDbFallback(config, platform) ? WASQLiteVFS.IDBBatchAtomicVFS : WASQLiteVFS.InMemoryVfs
}

/**
 * @internal Exported for testing
 * @param useOpfs - Whether the database lives on OPFS (see `shouldUseOpfs`); otherwise see `pickVfs`.
 * On 'safari-tauri' it also decides whether sync runs in a worker or in the tab.
 */
export const getPowerSyncOptions = (
  path: string,
  config: PowerSyncDatabaseConfig,
  useOpfs: boolean,
  platform: ReturnType<typeof getPlatform> = getPlatform(),
) => {
  const dbFilename = toDbFilename(path)
  const vfs = pickVfs(config, useOpfs, platform)

  if (config === 'default') {
    return {
      database: { dbFilename, vfs },
      schema: AppSchema as unknown as WebPowerSyncDatabaseOptions['schema'],
      // Always use the custom SharedWorker that runs sync data through the encryption middleware.
      // The middleware is data-driven (checks __enc: prefix per-value), so it safely passes through plaintext
      // when E2EE is disabled. This avoids a hard dependency on the /config endpoint at init time — if the
      // fetch fails, encrypted sync data is still decrypted correctly instead of being stored as ciphertext.
      sync: {
        worker: () =>
          new SharedWorker(new URL('./worker/ThunderboltSharedSyncImplementation.worker.ts', import.meta.url), {
            type: 'module',
            name: `shared-sync-${dbFilename}`,
          }),
      },
    }
  }

  /**
   * Safari (web) + Tauri (iOS/Desktop).
   * OPFSCoopSyncVFS avoids IDBBatchAtomicVFS + Asyncify ("Maximum call stack size exceeded"
   * on Safari/iOS) and SharedArrayBuffer + SharedWorker (iOS WKWebView black-screen crash).
   * Without OPFS (WebKitGTK on Tauri Linux) the database lives in IndexedDB, elsewhere in memory (`pickVfs`).
   *
   * `enableMultiTabs: true` selects SharedWebStreamingSyncImplementation, which drives the sync
   * worker over Comlink — a dedicated Worker (valid under tauri://) stands in for the SharedWorker,
   * keeping the sync stream off the UI thread.
   *
   * The DB worker is PowerSync's prebuilt worker, loaded from an absolute path because
   * `import.meta.url` fails under tauri:// for node_modules workers. It must be a URL, not a
   * factory: PowerSync posts the DB options to the sync worker, and a function can't be cloned.
   * With a URL PowerSync opens OPFS in a dedicated worker, but the IndexedDB and in-memory
   * fallbacks in a SharedWorker whenever `enableMultiTabs` is on. So the fallbacks turn it off and
   * sync in the tab instead.
   *
   * Docs: https://docs.powersync.com/debugging/troubleshooting#common-issues
   */
  return {
    database: {
      dbFilename,
      vfs,
      enableMultiTabs: useOpfs,
      worker: '/@powersync/worker.js',
    },
    schema: AppSchema as unknown as WebPowerSyncDatabaseOptions['schema'],
    sync: { worker: () => createDedicatedSyncWorker(dbFilename) },
  }
}

/**
 * Builds the dedicated Worker that hosts the sync stream on iOS/Safari.
 *
 * PowerSync drives a dedicated Worker directly as its Comlink endpoint and terminates it on
 * dispose; only the factory's declared return type is SharedWorker, hence the cast.
 */
const createDedicatedSyncWorker = (dbFilename: string): SharedWorker =>
  new Worker(new URL('./worker/ThunderboltDedicatedSyncImplementation.worker.ts', import.meta.url), {
    type: 'module',
    name: `dedicated-sync-${dbFilename}`,
  }) as unknown as SharedWorker

/**
 * PowerSync database implementation.
 * Wraps PowerSyncDatabase with Drizzle for type-safe queries.
 */
export class PowerSyncDatabaseImpl implements DatabaseInterface {
  private powerSync: PowerSyncDatabase | null = null
  private _db: AnyDrizzleDatabase | null = null
  private _isConnected = false
  private syncOperation: Promise<void> = Promise.resolve()
  private visibilityHandler: (() => void) | null = null
  private hiddenAt: number | null = null
  private _isReconnecting = false
  private disposeFullSyncLog: (() => void) | null = null
  private versionBlockHandler: (() => void) | null = null
  private keyringChannel: OwnedKeysSyncChannel | null = null
  private wakeHandler: (() => void) | null = null
  /** True while this boot binds stored credentials; a connect requested meanwhile defers to the boot connect. */
  private isBindingCredentials = false
  private vfs: WASQLiteVFS | null = null

  /** Serialize native connection ownership, including close, across async boundaries. */
  private enqueueSyncOperation(operation: () => Promise<void>): Promise<void> {
    const pending = this.syncOperation.then(operation)
    // A failed operation must not poison subsequent cleanup or an explicit retry.
    this.syncOperation = pending.catch(() => {})
    return pending
  }

  get db(): AnyDrizzleDatabase {
    if (!this._db) {
      throw new Error('PowerSync database not initialized. Call initialize() first.')
    }
    return this._db
  }

  /**
   * Get the underlying PowerSyncDatabase instance for direct access.
   * Useful for watching queries, sync status, etc.
   */
  get powerSyncInstance(): PowerSyncDatabase | null {
    return this.powerSync
  }

  /** Whether PowerSync is connected to the cloud */
  get isConnected(): boolean {
    return this._isConnected
  }

  async initialize(path: string): Promise<void> {
    if (this._db) {
      return // Already initialized
    }

    const config = getPowerSyncDatabaseConfig()
    const options = getPowerSyncOptions(path, config, await shouldUseOpfs(path, config))
    this.vfs = options.database.vfs
    console.info(`[PowerSync] Storage: ${options.database.dbFilename} (${this.vfs})`)
    // A reset deletes the IndexedDB database, but another tab holding it open can delay that.
    // Web only: Tauri has one window, and its IndexedDB may hold newer chats if OPFS vanished for a launch.
    if (
      this.vfs === WASQLiteVFS.OPFSCoopSyncVFS &&
      config === 'default' &&
      (await hasIndexedDbDatabase(options.database.dbFilename))
    ) {
      void deleteIndexedDbDatabase(options.database.dbFilename).catch((error) =>
        console.error('[PowerSync] Failed to delete the old IndexedDB database:', error),
      )
    }

    // Always use ThunderboltPowerSyncDatabase so sync data runs through the encryption middleware.
    // The middleware is data-driven (checks __enc: prefix), so it's a no-op when E2EE is disabled.
    // This removes the hard dependency on /config at init — if the fetch fails, sync still works correctly.
    this.powerSync = new ThunderboltPowerSyncDatabase(options)

    // Wrap with Drizzle for type-safe queries.
    this._db = wrapPowerSyncWithDrizzle(this.powerSync, {
      schema: drizzleSchema,
    }) as unknown as AnyDrizzleDatabase

    // Connect to PowerSync Cloud in the background. Do not block app init on the network
    // round-trip: connectToSync transitively awaits PowerSync's _isReadyPromise (WASQLite
    // WASM compile, OPFS setup, schema sync, offline-status read) plus /powersync/token and
    // the Cloud stream open — together ~10s on cold refresh. Local queries via Drizzle still
    // wait on _isReadyPromise internally, and `waitForInitialSync` registers a listener that
    // resolves once `statusForPriority(1).hasSynced` flips true (instant for returning users
    // via offline-status restore, or once the background connect lands for new users).
    // Registered before the background connect so a 426 arriving mid-connect is caught.
    this.startVersionBlockListener()
    this.startKeyringListener()

    void this.connectAfterBindingCredentials()
  }

  /**
   * Binds stored credentials to their destinations, then connects sync when it is
   * enabled. Credentials saved by an older version take the URL their row has as this
   * device left it, so a row moved by the next sync download never gets them.
   */
  async connectAfterBindingCredentials(): Promise<void> {
    this.isBindingCredentials = true
    await this.bindCredentials()
    this.isBindingCredentials = false
    if (isSyncEnabled()) {
      await this.connectToSync()
    }
  }

  /**
   * Bind stored credentials to their destinations. Never rejects: a failed binding is
   * logged and sync still connects, as it did before binding existed.
   */
  private async bindCredentials(): Promise<void> {
    try {
      await bindCredentialDestinations(this.db)
    } catch (error) {
      console.error('[PowerSync] Failed to bind credential destinations:', error)
    }
  }

  /**
   * Tear sync down the instant OUR backend rejects this build's version (HTTP
   * 426). A version-blocked client must not hold a sync stream: its local writes
   * would keep queuing in `ps_crud` and then flush after the upgrade, before the
   * E2EE keyring is provisioned — which is how plaintext reaches the server.
   *
   * The user's `syncEnabled` preference is deliberately left untouched (this is a
   * transient server-side block, not an opt-out), so sync resumes on its own once
   * the upgraded build connects. `isAppVersionUnsupported()` — which also covers
   * the persisted-config case, where a returning stale client is blocked before
   * any request is rejected — keeps `connectToSync` from re-opening the stream.
   */
  private startVersionBlockListener(): void {
    if (this.versionBlockHandler || typeof window === 'undefined') {
      return
    }
    this.versionBlockHandler = () => {
      console.warn('[PowerSync] App version rejected by backend (426) — disconnecting sync')
      void this.disconnectFromSync('version_blocked')
    }
    window.addEventListener(appVersionUnsupported, this.versionBlockHandler)
  }

  private stopVersionBlockListener(): void {
    if (this.versionBlockHandler) {
      window.removeEventListener(appVersionUnsupported, this.versionBlockHandler)
      this.versionBlockHandler = null
    }
  }

  /**
   * Connect once any tab or context stores this device's keys. A tab that was keyless at
   * boot never connected, and only the tab that stored the keys calls `resumeSync`
   * or `setSyncEnabled`; without this, the others would queue their writes in `ps_crud`
   * until a reload. The announcement also reaches the storing tab (BroadcastChannel skips
   * only the posting handle), where it is redundant but harmless: `connectToSync` is
   * serialized and a no-op while sync is off, already connected, or this device is still
   * keyless, so a spurious announcement costs nothing.
   *
   * An announcement is not the only way keys arrive, and it is not always delivered: a tab that
   * was not listening misses it, some webviews have no `BroadcastChannel`, and a store that
   * fails after the keys are saved never announces. The connect also refuses once and does not
   * retry on its own. So the tab asks again whenever it becomes visible, which bounds a missed
   * announcement to the next time someone looks at the tab. For a device that is still keyless
   * that repeats the canary probe each time, one small request.
   */
  private startKeyringListener(): void {
    if (this.keyringChannel || this.wakeHandler) {
      return
    }
    this.keyringChannel = createBroadcastKeysSyncChannel()
    this.keyringChannel?.channel.onMessage((message) => {
      if (announcesStoredKeys(message)) {
        void this.connectToSync()
      }
    })
    if (typeof document === 'undefined') {
      return
    }
    this.wakeHandler = () => {
      if (document.visibilityState === 'visible') {
        void this.connectToSync()
      }
    }
    document.addEventListener('visibilitychange', this.wakeHandler)
  }

  private stopKeyringListener(): void {
    this.keyringChannel?.close()
    this.keyringChannel = null
    if (this.wakeHandler) {
      document.removeEventListener('visibilitychange', this.wakeHandler)
      this.wakeHandler = null
    }
  }

  /**
   * Connect to PowerSync Cloud for syncing.
   * Call this when user enables sync.
   */
  connectToSync(): Promise<void> {
    return this.enqueueSyncOperation(() => this.connectToSyncNow())
  }

  private async connectToSyncNow(): Promise<void> {
    if (!this.powerSync || !this._db || !isSyncEnabled()) {
      return
    }

    if (this._isConnected) {
      return // Already connected
    }

    if (isAppVersionUnsupported()) {
      console.info('[PowerSync] Skipping connect — app version rejected by backend')
      return
    }

    // No connect may open before the binding: a download could move a model's URL before its
    // legacy key is bound. One requested mid-boot (a keys-sync announcement, `resumeSync`) is
    // dropped instead of awaited, because waiting here would hold the sync queue, and with it
    // close() and every disconnect, behind the binding. The boot connect that
    // `connectAfterBindingCredentials` runs once binding finishes takes its place.
    if (this.isBindingCredentials) {
      console.info('[PowerSync] Deferring connect until credential binding finishes')
      return
    }

    if (await this.refusesKeylessConnect()) {
      return
    }

    // The preference and the version gate can both flip while the key store is read. Their
    // disconnects are queued behind this connect and no-op while `_isConnected` is false, so only
    // this check keeps a stream from opening, and uploading, after the user turned sync off or the
    // backend rejected this build's version (426).
    if (!isSyncEnabled() || isAppVersionUnsupported()) {
      return
    }

    const connectStartedAt = performance.now()
    console.info('[PowerSync] Connecting…')

    // Temporary status listener used only to time the connect() lifecycle; disposed
    // before the long-lived sync-tracker listener is attached below.
    let connectingEnteredAt: number | null = null
    const disposeConnectTimer = this.powerSync.registerListener({
      statusChanged: (status) => {
        if (status.connecting && connectingEnteredAt === null) {
          connectingEnteredAt = performance.now()
          console.info(
            `[PowerSync] connecting=true (${Math.round(connectingEnteredAt - connectStartedAt)}ms after connect start)`,
          )
        } else if (!status.connecting && connectingEnteredAt !== null) {
          console.info(
            `[PowerSync] stream established (${Math.round(performance.now() - connectingEnteredAt)}ms in connecting state)`,
          )
          connectingEnteredAt = null
        }
      },
    })

    try {
      const cloudUrl = getLocalSetting('cloudUrl')
      const connector = new ThunderboltConnector(cloudUrl)
      // Use HTTP streaming to avoid WebSocket "invalid opcode 7" with self-hosted service (ws library).
      const connectInnerStartedAt = performance.now()
      await this.powerSync.connect(connector, {
        connectionMethod: SyncStreamConnectionMethod.HTTP,
        crudUploadThrottleMs: 5000,
      })
      console.info(`[PowerSync] powerSync.connect: ${Math.round(performance.now() - connectInnerStartedAt)}ms`)

      // The fire-and-forget connect from initialize() can race with the user disabling sync
      // mid-flight: disconnectFromSync would no-op while `_isConnected` is still false. Re-check
      // the preference here; if the user opted out during the ~10s connect window, tear down
      // immediately so we don't leave PowerSync connected against their will.
      if (!isSyncEnabled()) {
        console.info('[PowerSync] sync disabled during connect — disconnecting')
        await this.powerSync.disconnect()
        return
      }

      // Same race for the version gate: a 426 landing during the connect window
      // fires the listener while `_isConnected` is still false, so its
      // disconnectFromSync no-ops. Re-check here or we'd leave a blocked client
      // holding a live stream.
      if (isAppVersionUnsupported()) {
        console.info('[PowerSync] app version rejected during connect — disconnecting')
        await this.powerSync.disconnect()
        return
      }

      this._isConnected = true
      console.info(`[PowerSync] Connected (total ${Math.round(performance.now() - connectStartedAt)}ms)`)
      this.logFullSyncWhenReady(connectStartedAt)
      startSyncStatusListener(this.powerSync, getPowerSyncDatabaseConfig(), this.vfs)
      trackSyncEvent('sync_connect')
      this.startVisibilityReconnect()
    } catch (error) {
      console.warn('Failed to connect to PowerSync Cloud:', error)
      trackSyncEvent('sync_connect_error', { error: sanitizeErrorForTracking(error) })
    } finally {
      disposeConnectTimer()
    }
  }

  /** Disposes the pending full-sync log listener, if any. */
  private stopFullSyncLog(): void {
    this.disposeFullSyncLog?.()
    this.disposeFullSyncLog = null
  }

  /**
   * Logs when a full sync (all priorities) completes after this connect started, measured from connectToSync's start.
   * One-shot, and replaces any listener still pending from an earlier connect so a sync logs once.
   */
  private logFullSyncWhenReady(connectStartedAt: number): void {
    this.stopFullSyncLog()
    if (!this.powerSync) {
      return
    }
    const since = Date.now() - (performance.now() - connectStartedAt)
    const completedSince = (status: { lastSyncedAt?: Date }) => (status.lastSyncedAt?.getTime() ?? 0) >= since
    const log = () =>
      console.info(
        `[PowerSync] Full sync complete (${Math.round(performance.now() - connectStartedAt)}ms since connect)`,
      )
    const currentStatus = this.powerSync.currentStatus
    if (currentStatus && completedSince(currentStatus)) {
      log()
      return
    }
    const dispose = this.powerSync.registerListener({
      statusChanged: (status) => {
        if (completedSince(status)) {
          log()
          dispose()
        }
      },
    })
    this.disposeFullSyncLog = dispose
  }

  /**
   * Force a disconnect + reconnect cycle, guarded against concurrent attempts.
   * Used by both the visibility reconnect handler and manual retry button.
   * No-ops if a reconnect is already in-flight or sync is disabled.
   */
  async reconnect(trigger: 'visibility' | 'manual' = 'manual', hiddenDurationMs?: number): Promise<void> {
    if (this._isReconnecting) {
      return
    }
    this._isReconnecting = true
    try {
      await this.enqueueSyncOperation(() => this.reconnectNow(trigger, hiddenDurationMs))
    } finally {
      this._isReconnecting = false
    }
  }

  private async reconnectNow(trigger: 'visibility' | 'manual', hiddenDurationMs?: number): Promise<void> {
    // Mid-binding nothing has opened yet, and the boot connect that follows the binding
    // opens the stream, so there is nothing to reconnect and no failure to record.
    if (!this.powerSync || !isSyncEnabled() || isAppVersionUnsupported() || this.isBindingCredentials) {
      return
    }
    trackSyncEvent('sync_reconnect_start', { trigger })
    try {
      trackSyncEvent('sync_disconnect', { trigger: 'reconnect' })
      stopSyncStatusListener()
      this.stopFullSyncLog()
      await this.powerSync.disconnect()
      this._isConnected = false
      await this.connectToSyncNow()
      if (this._isConnected) {
        trackSyncEvent('sync_reconnect_success', {
          trigger,
          hidden_duration_ms: hiddenDurationMs,
        })
      } else {
        trackSyncEvent('sync_reconnect_error', {
          trigger,
          error: 'connectToSync failed internally',
        })
      }
    } catch (err) {
      console.warn('[PowerSync] Reconnect failed:', err)
      trackSyncEvent('sync_reconnect_error', { trigger, error: sanitizeErrorForTracking(err) })
    }
  }

  /**
   * Reconnect PowerSync when the app returns to foreground after being hidden.
   *
   * Browsers/OS silently kill background HTTP streams. The pending read hangs forever,
   * so PowerSync's `connected` status stays true even though the stream is dead.
   * We track how long the page was hidden — if >15s, the stream is almost certainly
   * dead, so we force disconnect + reconnect to restore it immediately.
   *
   * Only activated for safari-tauri config — on web (default), the SharedWorker
   * keeps the HTTP stream alive independently of page visibility.
   */
  private startVisibilityReconnect(): void {
    if (getPowerSyncDatabaseConfig() !== 'safari-tauri') {
      return
    }
    if (this.visibilityHandler || typeof document === 'undefined') {
      return
    }
    const hiddenThresholdMs = 15_000
    this.visibilityHandler = () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Date.now()
        trackSyncEvent('sync_visibility_change', { state: 'hidden' })
        return
      }
      const hiddenDuration = this.hiddenAt ? Date.now() - this.hiddenAt : undefined
      const willReconnect = Boolean(
        this._isConnected && this.powerSync && this.hiddenAt && hiddenDuration && hiddenDuration >= hiddenThresholdMs,
      )
      trackSyncEvent('sync_visibility_change', {
        state: 'visible',
        hidden_duration_ms: hiddenDuration,
        will_reconnect: willReconnect,
        ms_since_last_download: getMsSinceLastDownload(),
      })
      if (!this._isConnected || !this.powerSync || !this.hiddenAt) {
        return
      }
      this.hiddenAt = null
      if (!hiddenDuration || hiddenDuration < hiddenThresholdMs) {
        return
      }
      console.info(`[PowerSync] App was hidden for ${Math.round(hiddenDuration / 1000)}s — forcing reconnect`)
      void this.reconnect('visibility', hiddenDuration)
    }
    document.addEventListener('visibilitychange', this.visibilityHandler)
  }

  /**
   * A device with no Account Key must not open the stream: PowerSync uploads the queued writes
   * on connect, before any UI-side check could turn sync off. An AK alone is enough,
   * matching the connector's gate: a missing wrapped DEK is restored by the codec's key request
   * on download, which only runs once the stream is open. The saved sync
   * preference is left on so the re-enrollment prompt can offer recovery; keys that land
   * later reconnect via `resumeSync` in the tab that stored them and the keys-sync listener
   * in the others.
   *
   * Refusing still starts the connector's canary probe once, outside the queue, so an expired session or a
   * revoked device prompts re-authentication: no connector reaches PowerSync on this path,
   * and in cookie mode nothing else reports a 401. A key store that cannot be read refuses
   * too, failing closed, and is tracked like any other failed connect.
   */
  private async refusesKeylessConnect(): Promise<boolean> {
    try {
      if (await hasAccountKey()) {
        return false
      }
    } catch (error) {
      console.warn('[PowerSync] Skipping connect — could not read the key store:', error)
      trackSyncEvent('sync_connect_error', { error: sanitizeErrorForTracking(error) })
      return true
    }
    console.info('[PowerSync] Skipping connect — no Account Key on this device')
    // Not awaited: the probe is advisory and has no deadline, and this runs inside the sync
    // queue, where a stalled response would hold up close() and every later connect.
    void new ThunderboltConnector(getLocalSetting('cloudUrl')).surfaceKeylessAuthFailure()
    return true
  }

  private stopVisibilityReconnect(): void {
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = null
    }
  }

  /**
   * Disconnect from PowerSync Cloud.
   * Call this when user disables sync. `trigger` distinguishes that from the
   * involuntary teardown when the backend rejects this build's version.
   */
  disconnectFromSync(trigger: 'user' | 'version_blocked' = 'user'): Promise<void> {
    return this.enqueueSyncOperation(() => this.disconnectFromSyncNow(trigger))
  }

  private async disconnectFromSyncNow(trigger: 'user' | 'version_blocked'): Promise<void> {
    if (!this.powerSync || !this._isConnected) {
      return
    }

    try {
      trackSyncEvent('sync_disconnect', { trigger })
      this.stopVisibilityReconnect()
      stopSyncStatusListener()
      this.stopFullSyncLog()
      await this.powerSync.disconnect()
      this._isConnected = false
    } catch (error) {
      console.warn('Failed to disconnect from PowerSync Cloud:', error)
    }
  }

  /**
   * Wait for PowerSync's priority-1 streams to complete their initial sync (`user_essentials` —
   * settings, models, provider_connections, model_profiles, devices, chat_threads, projects — and
   * `device_self`). Lower-priority data (`user_data`: tasks, etc.; then `user_messages`: chat_messages)
   * continues streaming in the background. Also waits for this device's own row, without which
   * priority 1 can complete empty (see `waitForOwnDeviceRow`).
   *
   * Resolves after initialSyncTimeoutMs if sync never completes (e.g. network down).
   */
  async waitForInitialSync(): Promise<InitialSyncOutcome> {
    if (!this.powerSync || !isSyncEnabled()) {
      return 'disabled'
    }

    const startedAt = performance.now()
    console.info(`[PowerSync] Waiting for priority-${initialSyncPriority} sync…`)

    const abortController = new AbortController()
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(() => {
        timedOut = true
        console.warn(`[PowerSync] Initial sync timed out after ${initialSyncTimeoutMs / 1000}s`)
        resolve()
      }, initialSyncTimeoutMs)
    })

    try {
      const powerSync = this.powerSync
      await Promise.race([
        (async () => {
          await powerSync.waitForFirstSync({ signal: abortController.signal, priority: initialSyncPriority })
          await waitForOwnDeviceRow(powerSync, abortController.signal)
        })(),
        timeoutPromise,
      ])
      if (timedOut) {
        return 'timed_out'
      }
      console.info(
        `[PowerSync] Priority-${initialSyncPriority} sync complete (${Math.round(performance.now() - startedAt)}ms)`,
      )
      return 'synced'
    } catch (error) {
      // First sync is best-effort — the app must boot regardless. Swallow any unexpected
      // rejection so it never propagates to the initialization caller.
      console.warn('[PowerSync] waitForInitialSync failed; continuing without sync gate:', error)
      return 'failed'
    } finally {
      clearTimeout(timeoutId)
      // Disposes the listener inside waitForFirstSync if the timeout won the race (or if
      // sync already resolved, this is a no-op on the already-disposed listener).
      abortController.abort()
    }
  }

  close(): Promise<void> {
    return this.enqueueSyncOperation(() => this.closeNow())
  }

  private async closeNow(): Promise<void> {
    this.stopVisibilityReconnect()
    this.stopVersionBlockListener()
    this.stopKeyringListener()
    stopSyncStatusListener()
    this.stopFullSyncLog()
    if (this.powerSync) {
      await this.powerSync.disconnectAndClear()
      // Releases the storage too, so a reset can delete the OPFS file or the IndexedDB database.
      await this.powerSync.close()
      this.powerSync = null
      this._db = null
      this._isConnected = false
    }
  }
}
