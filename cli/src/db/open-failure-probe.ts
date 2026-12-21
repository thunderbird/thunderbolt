/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Spawned by open.test.ts: opens the database with a broken extension and must then exit on its own. */

import { loadNativeAssets } from './native-assets.ts'
import { openLocalDatabase } from './open.ts'

const [home] = process.argv.slice(2)
const assets = await loadNativeAssets()
const broken = { ...assets, extension: { name: assets.extension.name, bytes: new TextEncoder().encode('not a library') } }
const outcome = await openLocalDatabase({ home, assets: broken }).then(
  () => 'opened',
  () => 'rejected',
)
console.log(outcome)
