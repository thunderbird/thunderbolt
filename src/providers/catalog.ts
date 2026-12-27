/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OrgProviderType } from '@shared/org-connections'
import type { ProviderDefinition } from './registry'
import type { ProviderType } from './types'

/** Any provider a connection row can show: the device's, or one only an org connection uses. */
export type ConnectionProviderId = ProviderType | OrgProviderType

/**
 * Every provider's identity, for member and admin views alike. Key order is the member picker's order.
 * Who may use a provider comes from `providerTypes` (members), `orgCreatableProviderTypes` (admins can create) and
 * `orgProviderTypes` (org connections), not from this record.
 */
export const providerCatalog = {
  tinfoil: { name: 'Tinfoil', capabilities: ['models', 'search'], oauth: true, requiresUrl: false },
  otari: { name: 'Otari', capabilities: ['models', 'search'], oauth: true, requiresUrl: true },
  openrouter: { name: 'OpenRouter', capabilities: ['models'], oauth: true, requiresUrl: false },
  trustedrouter: { name: 'TrustedRouter', capabilities: ['models'], oauth: false, requiresUrl: false },
  openai: { name: 'OpenAI', capabilities: ['models'], oauth: true, requiresUrl: false },
  anthropic: { name: 'Anthropic', capabilities: ['models'], oauth: false, requiresUrl: false },
  custom: { name: 'OpenAI-compatible', capabilities: ['models'], oauth: false, requiresUrl: true },
  exa: { name: 'Exa', capabilities: ['search'], oauth: true, requiresUrl: false },
  brave: { name: 'Brave', capabilities: ['search'], oauth: false, requiresUrl: false },
  tavily: { name: 'Tavily', capabilities: ['search'], oauth: true, requiresUrl: false },
  fireworks: { name: 'Fireworks', capabilities: ['models'], oauth: false, requiresUrl: false },
  haystack: { name: 'Haystack', capabilities: [], oauth: false, requiresUrl: false },
} as const satisfies Record<ConnectionProviderId, Omit<ProviderDefinition, 'id' | 'defaultUrl'>>
