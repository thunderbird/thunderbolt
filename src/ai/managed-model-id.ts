/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

type ManagedAnthropicCatalog = {
  /** Pi catalog entry whose metadata the model uses; the wire keeps the managed slug. */
  catalogModelId: string
  /** Levels that differ from the borrowed entry. */
  thinkingLevelMap?: { off: null }
}

/**
 * Pi 0.82.1 has no Opus 5.5 entry, so Opus 5.5 borrows Opus 5's metadata. Opus 5 accepts disabled thinking
 * and Opus 5.5 answers it with a 400, so the borrowed entry must not offer off. The chat picker and the
 * built model both read this, so they offer and send the same levels. A `claude-` id is the upstream id
 * itself (an admin row), so it names its entry directly.
 */
export const managedAnthropicCatalog = (modelId: string): ManagedAnthropicCatalog => {
  const catalogId = modelId.startsWith('claude-') ? modelId : `claude-${modelId}`
  return catalogId === 'claude-opus-5-5'
    ? { catalogModelId: 'claude-opus-5', thinkingLevelMap: { off: null } }
    : { catalogModelId: catalogId }
}
