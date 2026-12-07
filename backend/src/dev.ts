/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Development and e2e only: the public server on `PORT` and the admin server on `ADMIN_PORT`, in
 * one process. PGlite lives in its process, so two processes can't share it. Production always
 * runs the two as separate services.
 */
import { startAdminServer } from './admin-server'
import { startServer } from '.'

await startServer()
const { db } = await import('@/db/client')
await startAdminServer({ database: db })
