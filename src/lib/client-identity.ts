/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { normalizeClientAppVersion } from '@shared/agent-core/client-identity'

/** The name Thunderbolt introduces itself with to every protocol peer (ACP agents, MCP servers). */
export const clientName = 'thunderbolt'

/** Reported when nothing injected `VITE_APP_VERSION`. Vite always does (build and dev server), so in
 *  practice only code run outside Vite, such as `bun test`, reaches this. */
const unversionedBuild = '0.0.0-dev'

/**
 * The `clientInfo` Thunderbolt sends in the ACP and MCP `initialize` handshakes: the product name and the
 * running build's version. Unlike `X-App-Version`, this is protocol-level identification meant for the peer,
 * so it is correct to send to external servers.
 */
export const getClientInfo = (): { name: string; version: string } => ({
  name: clientName,
  version: normalizeClientAppVersion(import.meta.env.VITE_APP_VERSION) ?? unversionedBuild,
})
