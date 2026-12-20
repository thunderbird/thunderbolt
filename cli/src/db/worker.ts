/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Worker entrypoint for the local PowerSync database. `@powersync/node`'s own worker needs better-sqlite3, a native
 * addon `bun build --compile` cannot bundle, so the database runs on `node:sqlite` (bun:sqlite under Bun). On macOS
 * bun:sqlite ships Apple's SQLite with extension loading disabled, so a libsqlite3 that allows it is swapped in
 * first. Linux uses Bun's bundled SQLite, which can load extensions.
 */

import { Database } from 'bun:sqlite'
import { startPowerSyncWorker } from '@powersync/node/worker.js'
import { workerData } from 'node:worker_threads'

type NativeWorkerData = { extensionPath: string; sqliteLib: string | null }

const { extensionPath, sqliteLib } = workerData as NativeWorkerData

if (sqliteLib !== null) Database.setCustomSQLite(sqliteLib)

startPowerSyncWorker({ extensionPath: () => extensionPath })
