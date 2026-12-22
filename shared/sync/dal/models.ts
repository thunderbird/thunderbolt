/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { and, eq, isNull } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../database'
import { modelsTable } from '../tables'

/** Read the live reasoning preference without resolving provider credentials or model availability. */
export const getModelReasoningEffortQuery = (db: AnyDrizzleDatabase, id: string) =>
  db
    .select({ reasoningEffort: modelsTable.reasoningEffort })
    .from(modelsTable)
    .where(and(eq(modelsTable.id, id), isNull(modelsTable.deletedAt)))
