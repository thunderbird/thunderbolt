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
