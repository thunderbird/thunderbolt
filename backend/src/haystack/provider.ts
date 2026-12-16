/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildWebSocketUrl } from '@/agents'
import { getSettings } from '@/config/settings'
import { createHmac } from 'crypto'
import { haystackConfig } from './agents'

/**
 * The socket for a granted pipeline agent on this backend. `rev` is a truncated HMAC of the agent's
 * workspace connection and pipeline settings, so the URL changes when an admin edits them, and the app
 * drops that agent's sessions instead of keeping a socket that refuses every turn. The route ignores it.
 */
export const haystackAgentUrl = (
  request: Request,
  agent: { id: string; providerConnectionId: string | null; config: unknown },
) => {
  const rev = createHmac('sha256', getSettings().betterAuthSecret)
    .update(`haystack-agent:${JSON.stringify([agent.providerConnectionId, haystackConfig.parse(agent.config)])}`)
    .digest('base64url')
    .slice(0, 16)
  return buildWebSocketUrl(request, `/haystack/ws?agent=${encodeURIComponent(agent.id)}&rev=${rev}`)
}
