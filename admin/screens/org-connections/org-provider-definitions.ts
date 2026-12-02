/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { ProviderDefinition } from '@/providers/registry'
import {
  isOrgCreatableProvider,
  orgCreatableProviders,
  orgProviderDefaultUrls,
  type OrgCreatableProviderType,
  type OrgProviderType,
} from '@shared/org-connections'

const modelProvider = { capabilities: ['models'], oauth: false, requiresUrl: false } as const

/** A creatable model provider, under the name members' apps also give it. */
const modelDefinition = <Id extends OrgCreatableProviderType>(id: Id) => ({
  id,
  name: orgCreatableProviders[id].name,
  ...modelProvider,
})

/** Each provider an admin can create a connection for, by id. Keys are API keys; only `custom` takes a URL. */
const creatableDefinitions: { [Id in OrgCreatableProviderType]: ProviderDefinition<Id> } = {
  openai: { ...modelDefinition('openai'), defaultUrl: orgProviderDefaultUrls.openai },
  anthropic: { ...modelDefinition('anthropic'), defaultUrl: orgProviderDefaultUrls.anthropic },
  openrouter: { ...modelDefinition('openrouter'), defaultUrl: orgProviderDefaultUrls.openrouter },
  fireworks: { ...modelDefinition('fireworks'), defaultUrl: orgProviderDefaultUrls.fireworks },
  custom: { ...modelDefinition('custom'), requiresUrl: true },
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
