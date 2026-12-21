/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AbstractPowerSyncDatabase } from '@powersync/common'
import { wrapPowerSyncWithDrizzle } from '@powersync/drizzle-driver'
import type { AnyDrizzleDatabase } from './database'
import * as relations from './relations'
import * as tables from './tables'

/** Tables plus relations: the schema generic every drizzle database in the app and the CLI is typed with. */
export * from './relations'
export * from './tables'

/** Wraps a PowerSync database with drizzle, typed with the shared schema (tables plus relations). */
export const toDrizzle = (powerSync: AbstractPowerSyncDatabase): AnyDrizzleDatabase =>
  wrapPowerSyncWithDrizzle(powerSync, { schema: { ...tables, ...relations } }) as unknown as AnyDrizzleDatabase
