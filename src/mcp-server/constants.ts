/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The fixed loopback port the desktop shell listens on; mirrors `MCP_PORT` in `src-tauri/src/mcp_server.rs`. */
export const mcpPort = 17430

/** The URL MCP clients connect to. */
export const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
