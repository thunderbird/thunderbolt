/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ImageSupport } from './defaults/models'
import {
  isOrgCreatableProvider,
  type OrgConnectionTestFailure,
  type OrgCreatableProviderType,
  type OrgProviderType,
} from './org-connections'

/**
 * An org model as a member's app sees it. The app picks it as `org:<id>`; no upstream id, URL or
 * connection, only the type of provider the connection is, for its label and icon.
 */
export type MemberOrgModel = {
  id: string
  name: string
  provider: OrgCreatableProviderType
  vendor: string | null
  description: string | null
  /** The request format the backend speaks to the model's connection. */
  wire: 'openai' | 'anthropic'
  toolUsage: boolean
  isConfidential: boolean
  startWithReasoning: boolean
  reasoningEffort: string | null
  supportsParallelToolCalls: boolean
  contextWindow: number | null
  imageSupport: ImageSupport | null
}

/**
 * The request format each creatable provider's models speak. A connection whose provider has none
 * (search, agent and deployment-only providers) can't hold a model.
 */
export const orgModelWires = {
  openai: 'openai',
  openrouter: 'openai',
  fireworks: 'openai',
  custom: 'openai',
  anthropic: 'anthropic',
} as const satisfies Record<OrgCreatableProviderType, MemberOrgModel['wire']>

/** The wire of `provider`'s models, or null when it can't hold one. */
export const orgModelWireOf = (provider: OrgProviderType): MemberOrgModel['wire'] | null =>
  isOrgCreatableProvider(provider) ? orgModelWires[provider] : null

/** An org model as the admin API shows it, with its connection's name and state. Timestamps are ISO 8601 strings. */
export type OrgModel = {
  id: string
  providerConnectionId: string
  connectionName: string
  provider: OrgProviderType
  connectionEnabled: boolean
  name: string
  model: string
  enabled: boolean
  toolUsage: boolean
  imageSupport: ImageSupport | null
  createdAt: string
  updatedAt: string
}

/** Models to add on one connection. A model the connection already has is skipped. */
export type CreateOrgModelsBody = {
  providerConnectionId: string
  models: { model: string; name: string; toolUsage?: boolean; imageSupport?: ImageSupport | null }[]
}

/** At least one field. */
export type UpdateOrgModelBody = { name?: string; model?: string; toolUsage?: boolean; enabled?: boolean }

/** A model a connection's provider lists. `supportsImages` is undefined when the provider doesn't say. */
export type OrgModelCatalogItem = { id: string; name?: string; supportsImages?: boolean }

export type OrgModelCatalogResult =
  | { ok: true; items: OrgModelCatalogItem[] }
  | { ok: false; reason: OrgConnectionTestFailure }

export type TestOrgModelBody = { providerConnectionId: string; model: string }

/** `toolSupport` is the member probe's verdict: whether the model took a request with a tool. */
export type OrgModelTestResult =
  | { ok: true; toolSupport: 'supported' | 'unsupported' }
  | { ok: false; reason: OrgConnectionTestFailure }
