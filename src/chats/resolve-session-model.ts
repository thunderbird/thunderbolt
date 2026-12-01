/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isBuiltInAgent } from '@/defaults/agents'
import { isModelReady, matchesThreadConfidentiality } from '@/settings/models/model-policy'
import type { Model } from '@/types'
import type { Agent } from '@/types/acp'
import { isOrgModelId } from '@shared/org-model-id'
import { orgModelPlaceholder } from '@/dal/org-models'

/**
 * Resolve built-in inference against the current available-model list so edits,
 * credential changes, and provider disconnects cannot leave a stale selection.
 * Prefer the selected model when still usable. A model of this device's own
 * falls back to the first other one matching the thread's confidentiality,
 * never to an org model; with none, it stays as a placeholder. An org model
 * gone from the list becomes an org placeholder and is never replaced: the
 * member chooses. One still listed but unusable here keeps its row. The composer and send guard independently reject selections absent
 * from the usable list.
 * Other agents manage their own inference and keep their selection untouched.
 */
export const resolveSessionModel = (
  agent: Agent,
  chatThread: { isEncrypted: number } | null,
  currentModel: Model,
  models: Model[],
): Model => {
  if (!isBuiltInAgent(agent)) {
    return currentModel
  }
  const available = models.filter((model) => isModelReady(model) && matchesThreadConfidentiality(model, chatThread))
  const same = available.find((model) => model.id === currentModel.id)
  if (same) {
    return same
  }
  if (isOrgModelId(currentModel.id)) {
    // Gone from the list: a placeholder, made once (it is never ready, so a re-run keeps it). Still
    // listed but held back (a private-chat lock): the named row stays, and the send guard holds it.
    const gone = !models.some((model) => model.id === currentModel.id)
    return gone && isModelReady(currentModel) ? orgModelPlaceholder(currentModel.id) : currentModel
  }
  return available.find((model) => !isOrgModelId(model.id)) ?? currentModel
}
