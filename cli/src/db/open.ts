/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Opens the CLI's local PowerSync database. It never connects: sync stays off. */

import { LogLevels, PowerSyncDatabase, type PowerSyncLogger } from '@powersync/node'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { toDrizzle } from '../../../shared/sync/drizzle.ts'
import { AppSchema } from '../../../shared/sync/powersync-schema.ts'
import { ensureSecureDir } from '../lib/secure-fs.ts'
import { databaseDir } from '../paths.ts'
import { extractNativeAssets, type NativeAssets } from './native-assets.ts'

const databaseFileName = 'thunderbolt.db'

/**
 * A compiled binary finds the worker by its build entrypoint path (relative to cli/, where the build runs), because
 * `import.meta.url` there points at the flattened bundle root. From source it is a plain file URL.
 */
const workerEntry = (): string | URL =>
  import.meta.dir.startsWith('/$bunfs/') ? './src/db/worker.ts' : new URL('./worker.ts', import.meta.url)

/** An open local database. `close()` must run on every exit path, or the worker thread keeps the process alive. */
export type LocalDatabase = {
  readonly powerSync: PowerSyncDatabase
  readonly db: ReturnType<typeof toDrizzle>
  readonly path: string
  readonly close: () => Promise<void>
}

/**
 * `close()` waits for `waitForReady`, which never resolves once the worker failed to load a native library, so it
 * cannot release PowerSync's self-rearming 120 s cleanup timer; that timer would keep the process alive forever.
 * PowerSync exposes no public way to stop it, so reach the one `dispose()` it calls from `close()`.
 */
const releaseTriggerTimer = (powerSync: PowerSyncDatabase): void => {
  ;(powerSync as unknown as { triggersImpl: { dispose: () => void } }).triggersImpl.dispose()
}

/**
 * The SDK logs sync progress ("Could not apply checkpoint...") to the console, which lands in the middle of the TUI.
 * Keep only its errors, and hand them to the caller.
 */
const errorsOnlyLogger = (report: ((message: string) => void) | undefined): PowerSyncLogger => ({
  log: ({ level, message, error }) => {
    if (level < LogLevels.error) return
    report?.(`PowerSync: ${message}${error instanceof Error ? ` (${error.message})` : ''}\n`)
  },
})

/** Opens (creating if needed) `<home>/db/thunderbolt.db` through a worker running on the bundled SQLite. */
export const openLocalDatabase = async ({
  home,
  assets,
  report,
}: {
  home: string
  assets?: NativeAssets
  /** Receives the SDK's error-level log lines; without it they are dropped. */
  report?: (message: string) => void
}): Promise<LocalDatabase> => {
  const dbLocation = databaseDir(home)
  await ensureSecureDir(dbLocation)
  const { extensionPath, sqliteLib } = await extractNativeAssets(home, assets)
  const workers: Worker[] = []
  // A worker that dies while loading its native libraries never answers, so `waitForReady` would wait forever.
  const workerFailure = Promise.withResolvers<never>()
  workerFailure.promise.catch(() => {})
  const onError = (error: Error) => workerFailure.reject(error)
  const onExit = (code: number) => workerFailure.reject(new Error(`the database worker exited with code ${code}`))
  const powerSync = new PowerSyncDatabase({
    schema: AppSchema,
    logger: errorsOnlyLogger(report),
    database: {
      dbFilename: databaseFileName,
      dbLocation,
      implementation: { type: 'node:sqlite' },
      openWorker: (_, options) => {
        const worker = new Worker(workerEntry(), {
          ...options,
          workerData: { ...options?.workerData, extensionPath, sqliteLib },
        })
        worker.on('error', onError)
        worker.on('exit', onExit)
        workers.push(worker)
        return worker
      },
    },
  })
  try {
    await Promise.race([powerSync.waitForReady(), workerFailure.promise])
  } catch (error) {
    await Promise.all(workers.map((worker) => worker.terminate()))
    releaseTriggerTimer(powerSync)
    throw error
  }
  // After a successful open, a later worker crash surfaces through PowerSync's own queries, not this race.
  for (const worker of workers) {
    worker.off('error', onError)
    worker.off('exit', onExit)
  }
  return {
    powerSync,
    db: toDrizzle(powerSync),
    path: join(dbLocation, databaseFileName),
    close: () => powerSync.close(),
  }
}
