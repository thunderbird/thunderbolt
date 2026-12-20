/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * The home every database test in this process opens. The process loads its custom SQLite from one path only, and
 * the extracted library's path depends on the home, so test files that each used their own home would fail to open.
 */
export const sharedTestHome = join(tmpdir(), `thunderbolt-db-tests-${process.pid}`)
