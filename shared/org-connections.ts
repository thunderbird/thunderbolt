/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OrgResourceOrigin } from './org-resources'

/** Providers an org connection can point at: AI, search and agent backends. */
export const orgProviderTypes = [
  'openai',
  'anthropic',
  'openrouter',
  'fireworks',
  'custom',
  'tinfoil',
  'exa',
  'haystack',
] as const

export type OrgProviderType = (typeof orgProviderTypes)[number]

/** Provider-specific settings stored in `org_provider_connection.config`. */
export type OrgConnectionConfig = {
  haystack: { workspace: string }
} & { [K in Exclude<OrgProviderType, 'haystack'>]: Record<string, never> }

export const orgMcpServerTypes = ['http', 'sse'] as const

export type OrgMcpServerType = (typeof orgMcpServerTypes)[number]

/** What the admin API shows of a stored key: whether one is set, and its last 4 characters. */
export type OrgSecretView = { set: false } | { set: true; last4: string }

/** An org MCP server as a member's app sees it. `viaProxy` routes it through the backend proxy. */
export type MemberOrgMcpServer = {
  id: string
  name: string
  type: OrgMcpServerType
  url: string
  viaProxy: boolean
}

/** The providers an admin can create a connection for. */
export const orgCreatableProviderTypes = ['openai', 'anthropic', 'openrouter', 'fireworks', 'custom'] as const

export type OrgCreatableProviderType = (typeof orgCreatableProviderTypes)[number]

/** Whether admins can create a connection for `provider`. */
export const isOrgCreatableProvider = (provider: string): provider is OrgCreatableProviderType =>
  (orgCreatableProviderTypes as readonly string[]).includes(provider)

/**
 * The fixed upstream root of each creatable provider but `custom`, which takes the admin's URL. A key
 * binds to the exact URL, so inference must use these as they are. Anthropic's is the SDK's API root.
 */
export const orgProviderDefaultUrls = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  openrouter: 'https://openrouter.ai/api/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
} as const satisfies Record<Exclude<OrgCreatableProviderType, 'custom'>, string>

/**
 * The upstream root of each deployment provider that `orgProviderDefaultUrls` has no entry for: Exa's fixed one, and
 * Tinfoil's default when `TINFOIL_ENCLAVE_URL` is unset.
 */
export const orgDeploymentUrls = { exa: 'https://api.exa.ai', tinfoil: 'https://inference.tinfoil.sh/v1' } as const

/** The deployment providers whose URL comes from the env, so admins may change it. */
export const orgDeploymentUrlProviders = [
  'anthropic',
  'tinfoil',
  'haystack',
] as const satisfies readonly OrgProviderType[]

/** Whether admins may change a deployment connection's URL: only where the env gave one. */
export const isOrgDeploymentUrlProvider = (provider: OrgProviderType) =>
  (orgDeploymentUrlProviders as readonly OrgProviderType[]).includes(provider)

/** A provider connection as the admin API shows it. Timestamps are ISO 8601 strings. */
export type OrgProviderConnection = {
  id: string
  provider: OrgProviderType
  name: string
  url: string
  origin: OrgResourceOrigin
  enabled: boolean
  credential: OrgSecretView
  createdAt: string
  updatedAt: string
}

/** `url` is for `custom` only; every other provider needs `apiKey`. */
export type CreateOrgProviderConnectionBody = {
  provider: OrgCreatableProviderType
  name: string
  url?: string
  apiKey?: string
}

/** At least one field. `apiKey: null` clears the key, for `custom` only; a URL change needs a new key or the clear. */
export type UpdateOrgProviderConnectionBody = {
  name?: string
  url?: string
  apiKey?: string | null
  enabled?: boolean
}

/** A draft with a typed key, or a saved connection (`connectionId`) with its stored key. */
export type TestOrgProviderConnectionBody = {
  provider: OrgCreatableProviderType
  url?: string
  apiKey?: string
  connectionId?: string
}

export type OrgConnectionTestFailure = 'auth' | 'not_found' | 'rate_limit' | 'connection' | 'blocked' | 'upstream_error'

export type OrgConnectionTestResult = { ok: true } | { ok: false; reason: OrgConnectionTestFailure }

/** An org MCP server as the admin API shows it. Timestamps are ISO 8601 strings. */
export type OrgMcpServer = {
  id: string
  name: string
  type: OrgMcpServerType
  url: string
  enabled: boolean
  credential: OrgSecretView
  createdAt: string
  updatedAt: string
}

/** `token` is for `http` servers only. */
export type CreateOrgMcpServerBody = { name: string; type: OrgMcpServerType; url: string; token?: string }

/** At least one field. `token: null` clears the key; a URL change needs a new key or the clear. */
export type UpdateOrgMcpServerBody = {
  name?: string
  type?: OrgMcpServerType
  url?: string
  token?: string | null
  enabled?: boolean
}

/** A draft with a typed token, or a saved server (`serverId`), whose stored type, URL and key win. */
export type TestOrgMcpServerBody = { type: OrgMcpServerType; url: string; token?: string; serverId?: string }

export type OrgMcpServerTestFailure = 'unauthorized' | 'connection' | 'blocked' | 'protocol'

export type OrgMcpServerTestResult = { ok: true; tools: string[] } | { ok: false; reason: OrgMcpServerTestFailure }
