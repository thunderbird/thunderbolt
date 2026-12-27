/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The fake bearer the org MCP fake server requires. Not a real key. */
export const orgMcpServerToken = 'sk-test-org-mcp-e2e-token'

/** The fake MCP server `e2e/global-setup.ts` starts for org MCP specs; it answers only with `orgMcpServerToken`. */
export const orgMcpServerUrl = 'http://127.0.0.1:9886/mcp'
