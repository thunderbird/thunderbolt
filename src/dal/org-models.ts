/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { asc, eq } from 'drizzle-orm'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { orgModelsTable } from '../db/tables'
import type { Model } from '@/types'
import { isOrgCreatableProvider, type OrgCreatableProviderType } from '@shared/org-connections'

/*
 * The org models the member may pick, from the local-only `org_models` table the org resources sync
 * fills. They are never written into the synced `models` table; only their `org:<id>` id reaches a
 * synced row (`settings.selected_model`, `chat_messages.model_id`).
 */

type OrgModelRow = typeof orgModelsTable.$inferSelect

/** Drizzle query for the org models the app last fetched, by name. Read-only here: only the sync writes it. */
export const getOrgModels = (db: AnyDrizzleDatabase) =>
  db.select().from(orgModelsTable).orderBy(asc(orgModelsTable.name), asc(orgModelsTable.id))

/** One org model by its pick id (`org:<id>`), or undefined. */
export const getOrgModel = async (db: AnyDrizzleDatabase, id: string): Promise<OrgModelRow | undefined> =>
  db.select().from(orgModelsTable).where(eq(orgModelsTable.id, id)).get()

/**
 * The provider an org model's row names, if this build knows it. A row fetched before the backend sent
 * a provider still knows an Anthropic wire is an Anthropic connection; one this build doesn't know is null.
 */
const orgProviderOf = (row: OrgModelRow): OrgCreatableProviderType | null => {
  if (row.provider === null) {
    return row.wire === 'anthropic' ? 'anthropic' : null
  }
  return isOrgCreatableProvider(row.provider) ? row.provider : null
}

/**
 * An org model as the chat runs it: a backend-routed `thunderbolt` model whose `model` is its pick
 * id, which the backend resolves. Vendor `anthropic` sends it to the Messages route, anything else to
 * completions. It has no key, URL or connection here; `orgProvider` only names and draws it.
 */
export const orgRowToModel = (row: OrgModelRow): Model => ({
  id: row.id,
  provider: 'thunderbolt',
  vendor: row.wire === 'anthropic' ? 'anthropic' : null,
  name: row.name,
  model: row.id,
  url: null,
  apiKey: null,
  isSystem: 0,
  enabled: 1,
  toolUsage: row.toolUsage,
  isConfidential: row.isConfidential,
  startWithReasoning: row.startWithReasoning,
  reasoningEffort: row.reasoningEffort,
  supportsParallelToolCalls: row.supportsParallelToolCalls,
  contextWindow: row.contextWindow,
  deletedAt: null,
  defaultHash: null,
  description: row.description,
  userId: null,
  imageSupport: row.imageSupport,
  orgProvider: orgProviderOf(row),
})

/**
 * A stand-in for an org model this device doesn't have (removed, or another org's): never in the
 * store's list, so the picker shows nothing selected and the send guard refuses it. A chat held on it
 * waits for the member to pick another model instead of moving to one silently.
 */
export const orgModelPlaceholder = (id: string): Model => ({
  ...orgRowToModel({
    id,
    name: '',
    provider: null,
    vendor: null,
    description: null,
    wire: 'openai',
    toolUsage: 1,
    isConfidential: 0,
    startWithReasoning: 0,
    reasoningEffort: null,
    supportsParallelToolCalls: 1,
    contextWindow: null,
    imageSupport: null,
  }),
  enabled: 0,
})
