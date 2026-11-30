/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
