/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../database'
import { modelProfilesTable } from '../tables'

/** Query only provider options for reasoning controls, including live synced profile updates. */
export const getModelProviderOptionsQuery = (db: AnyDrizzleDatabase, modelId: string) =>
  db
    .select({ providerOptions: modelProfilesTable.providerOptions })
    .from(modelProfilesTable)
    .where(and(eq(modelProfilesTable.modelId, modelId), isNull(modelProfilesTable.deletedAt)))
