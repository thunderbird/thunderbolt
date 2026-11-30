/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ProviderDefinition } from '@/providers/registry'
import {
  isOrgCreatableProvider,
  orgProviderDefaultUrls,
  type OrgCreatableProviderType,
  type OrgProviderType,
} from '@shared/org-connections'

const modelProvider = { capabilities: ['models'], oauth: false, requiresUrl: false } as const

/** Each provider an admin can create a connection for, by id. Keys are API keys; only `custom` takes a URL. */
const creatableDefinitions: { [Id in OrgCreatableProviderType]: ProviderDefinition<Id> } = {
  openai: { id: 'openai', name: 'OpenAI', ...modelProvider, defaultUrl: orgProviderDefaultUrls.openai },
  anthropic: { id: 'anthropic', name: 'Anthropic', ...modelProvider, defaultUrl: orgProviderDefaultUrls.anthropic },
  openrouter: { id: 'openrouter', name: 'OpenRouter', ...modelProvider, defaultUrl: orgProviderDefaultUrls.openrouter },
  fireworks: { id: 'fireworks', name: 'Fireworks', ...modelProvider, defaultUrl: orgProviderDefaultUrls.fireworks },
  custom: { id: 'custom', name: 'OpenAI-compatible', ...modelProvider, requiresUrl: true },
}

/** The providers an admin can create a connection for, in the picker's order. */
export const orgProviderDefinitions: readonly ProviderDefinition<OrgCreatableProviderType>[] =
  Object.values(creatableDefinitions)

/** The definition of a provider admins can create; undefined for any other. */
export const findCreatableDefinition = (provider: string): ProviderDefinition<OrgCreatableProviderType> | undefined =>
  isOrgCreatableProvider(provider) ? creatableDefinitions[provider] : undefined

/** Names of providers a deployment connection may use but an admin can't create. */
const otherProviderNames: Record<Exclude<OrgProviderType, OrgCreatableProviderType>, string> = {
  tinfoil: 'Tinfoil',
  exa: 'Exa',
  haystack: 'Haystack',
}

/** A provider's definition, for any provider an org connection can use. */
export const getOrgProviderDefinition = (provider: OrgProviderType): ProviderDefinition<OrgProviderType> =>
  isOrgCreatableProvider(provider)
    ? creatableDefinitions[provider]
    : { id: provider, name: otherProviderNames[provider], ...modelProvider }
