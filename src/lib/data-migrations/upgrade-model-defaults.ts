/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { modelsTable } from '@/db/tables'
import { hashModel, type SharedModel } from '@shared/models'
import { eq } from 'drizzle-orm'

type LineageTarget = Pick<SharedModel, 'id' | 'model' | 'name' | 'contextWindow' | 'vendor' | 'description'>

const opusTarget: LineageTarget = {
  id: '019af08a-c27b-7074-8aac-95315d1ef3fd',
  name: 'Opus 5.5',
  model: 'opus-5-5',
  contextWindow: 1_000_000,
  vendor: 'anthropic',
  description: 'Top-tier Anthropic reasoning',
}

const glmTarget: LineageTarget = {
  id: '019e7580-2b0e-719c-a43f-d2b56e7f31b4',
  name: 'GLM 5.3',
  model: 'glm-5-3',
  contextWindow: 131072,
  vendor: 'zhipu',
  description: 'Confidential chat via Thunderbolt',
}

const deepSeekFlashTarget: LineageTarget = {
  id: '01a06dd7-67ee-75be-b957-2b746271c49d',
  name: 'DeepSeek V4.1 Flash',
  model: 'deepseek-v4-1-flash',
  contextWindow: 1_048_576,
  vendor: 'deepseek',
  description: 'Fast, low-cost confidential chat with image support',
}

// Reused ids must move past legacy slugs even when user edits block normal
// reconciliation. Enumerate shipped slugs/names to preserve custom identities.
const modelLineages = [
  {
    target: opusTarget,
    legacySlugs: ['sonnet-4.5', 'opus-4.8', 'opus-5'],
    legacyNames: ['sonnet-4.5', 'Sonnet 4.5', 'Opus 4.8', 'Opus 5'],
  },
  {
    target: glmTarget,
    legacySlugs: ['glm-5-1', 'glm-5-2'],
    legacyNames: ['GLM 5.1', 'GLM 5.2'],
  },
  {
    target: deepSeekFlashTarget,
    legacySlugs: ['deepseek-v4-flash', 'glm-5-3-flash'],
    legacyNames: ['DeepSeek V4 Flash', 'GLM 5.3 Flash'],
  },
]

/** Normalize reused model identities so stale defaults cannot restore legacy slugs. */
export const normalizeModelDefault = (model: SharedModel): SharedModel => {
  const lineage = modelLineages.find(({ target }) => target.id === model.id)
  if (!lineage || !lineage.legacySlugs.includes(model.model)) {
    return model
  }

  return {
    ...model,
    model: lineage.target.model,
    name: lineage.legacyNames.includes(model.name) ? lineage.target.name : model.name,
    contextWindow: lineage.target.contextWindow,
    // vendor/description are server-owned metadata (outside the edit hash). A
    // lineage that changes vendor (zhipu → deepseek for Flash) must carry it, or
    // the reused row resolves Pi compatibility against the stale vendor and every
    // send throws compatibility-missing. Reconcile already does this for intact
    // rows; edited rows only pass through here.
    vendor: lineage.target.vendor,
    description: lineage.target.description,
  }
}

/** Upgrade active canonical rows while preserving user customizations. */
export const upgradeModelDefaults = async (db: AnyDrizzleDatabase): Promise<void> => {
  for (const { target, legacySlugs } of modelLineages) {
    const existing = await db.select().from(modelsTable).where(eq(modelsTable.id, target.id)).get()
    if (!existing || existing.deletedAt !== null || existing.model === null || !legacySlugs.includes(existing.model)) {
      continue
    }

    const existingModel = existing as SharedModel
    const migratedModel = normalizeModelDefault(existingModel)
    const isIntact = existing.defaultHash !== null && hashModel(existingModel) === existing.defaultHash

    await db
      .update(modelsTable)
      .set({
        model: migratedModel.model,
        name: migratedModel.name,
        vendor: migratedModel.vendor,
        description: migratedModel.description,
        contextWindow: isIntact ? migratedModel.contextWindow : existingModel.contextWindow,
        defaultHash: isIntact ? hashModel(migratedModel) : existing.defaultHash,
      })
      .where(eq(modelsTable.id, target.id))
  }
}
