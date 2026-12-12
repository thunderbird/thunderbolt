/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { isDeploymentOrgAgent, isOrgAgent } from '@/dal/org-agents'
import type { Agent } from '@/types/acp'

/**
 * Human label for where an ACP agent lives: the endpoint host for WebSocket
 * agents, or a generic peer label for iroh targets (a bare NodeId / ticket is
 * not a URL and is too long to display). Never throws in render.
 */
export const acpEndpointLabel = (i18n: I18n, agent: Pick<Agent, 'transport' | 'url'>): string => {
  if (agent.transport === 'iroh') {
    return i18n._(msg`iroh peer`)
  }
  if (!agent.url) {
    return ''
  }
  try {
    return new URL(agent.url).host
  } catch {
    return agent.url
  }
}

/**
 * Secondary provenance line for an agent row and the detail-header subtitle.
 * Tells the user where the agent came from; both surfaces read the same
 * string so the row and the detail never drift.
 */
export const agentProvenanceLine = (i18n: I18n, agent: Agent): string => {
  if (agent.type === 'built-in') {
    return i18n._(msg`Your agent · built into the app`)
  }
  const host = acpEndpointLabel(i18n, agent)
  if (isDeploymentOrgAgent(agent)) {
    return i18n._(msg`Deployment agent · ${host}`)
  }
  if (isOrgAgent(agent)) {
    // An admin agent's url is the backend's own route, so the host says nothing useful.
    return i18n._(msg`Organization agent`)
  }
  if (agent.isSystem === 1) {
    return i18n._(msg`System agent · always available`)
  }
  return i18n._(msg`Connected agent · ${host}`)
}
