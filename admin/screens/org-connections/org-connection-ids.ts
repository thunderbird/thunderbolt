/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

/*
 * Connections lists provider connections and MCP servers on one page, so a selection id names its
 * kind as well as its row.
 */

/** The selection id that opens a provider connection on Connections. */
export const providerConnectionItemId = (connectionId: string) => `provider:${connectionId}`

/** The selection id that opens an MCP server on Connections. */
export const mcpServerItemId = (serverId: string) => `mcp:${serverId}`

/** The selection id of the form that adds back the removed deployment connection `connectionId`. */
export const addBackItemId = (connectionId: string) => `add-back:${connectionId}`

/** The selection id of the New Connection picker. */
export const newConnectionItemId = 'new'

/** The selection id of the form that creates a connection for `provider`. */
export const newProviderConnectionItemId = (provider: string) => `new-provider-${provider}`

/** The selection id of the form that adds an MCP server. */
export const newMcpServerItemId = 'new-mcp'

/** What a Connections selection id opens. */
export type ConnectionItem =
  | { kind: 'picker' }
  | { kind: 'new-provider'; provider: string }
  | { kind: 'new-mcp' }
  | { kind: 'provider'; id: string }
  | { kind: 'mcp'; id: string }
  | { kind: 'add-back'; id: string }

/** Read a Connections selection id; anything else opens nothing. */
export const parseConnectionItemId = (itemId: string): ConnectionItem | null => {
  if (itemId === newConnectionItemId) {
    return { kind: 'picker' }
  }
  if (itemId === newMcpServerItemId) {
    return { kind: 'new-mcp' }
  }
  const [prefix, ...rest] = itemId.split(':')
  const id = rest.join(':')
  if (itemId.startsWith('new-provider-')) {
    return { kind: 'new-provider', provider: itemId.slice('new-provider-'.length) }
  }
  if (prefix === 'provider' && id) {
    return { kind: 'provider', id }
  }
  if (prefix === 'add-back' && id) {
    return { kind: 'add-back', id }
  }
  return prefix === 'mcp' && id ? { kind: 'mcp', id } : null
}
