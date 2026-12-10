/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ManagedDirectProvider } from './client'
import type { ManagedInferenceIdentity } from './usage-ledger'

/** The upstream id of the built-in Opus model. */
export const opusModelId = 'claude-opus-5-5'

export type ManagedAgentIdentity = ManagedInferenceIdentity & { provider: ManagedDirectProvider }

/**
 * The models the hosted agent may run as `AGENT_MODEL`, keyed by the id the provider's API takes: a Fireworks
 * serverless id (`accounts/fireworks/models/<name>`) or an Anthropic id. Each needs a price row too, which
 * admission checks per request.
 */
export const managedAgentModels = new Map<string, ManagedAgentIdentity>(
  [
    { provider: 'fireworks', model: 'accounts/fireworks/models/glm-5p3' } as const,
    { provider: 'fireworks', model: 'accounts/fireworks/models/minimax-m3' } as const,
    { provider: 'anthropic', model: opusModelId } as const,
  ].map((identity) => [identity.model, identity]),
)
