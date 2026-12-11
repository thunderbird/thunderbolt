/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Seed source only. Read by the backend seed at boot (and by tests and dev tooling);
 * the app gets its models from `/config` and must not import this file.
 */

import { type ImageSupport, type SharedModel } from '../models'

/**
 * Default system models shipped with the application.
 * These are upserted on app start and serve as the baseline for diff comparisons.
 * Each model is exported individually so it can be referenced by automations.
 */

/**
 * This default keeps a stable row identity so persisted model references remain valid.
 * Generic defaults reconciliation upgrades unmodified rows in place.
 */
export const defaultModelOpus55: SharedModel = {
  id: '019af08a-c27b-7074-8aac-95315d1ef3fd',
  name: 'Opus 5.5',
  provider: 'thunderbolt',
  model: 'opus-5-5',
  isSystem: 1,
  enabled: 1,
  isConfidential: 0,
  contextWindow: 1_000_000,
  toolUsage: 1,
  startWithReasoning: 0,
  supportsParallelToolCalls: 1,
  deletedAt: null,
  url: null,
  defaultHash: null,
  vendor: 'anthropic',
  description: 'Top-tier Anthropic reasoning',
  userId: null,
}

export const defaultModelDeepSeekV41Flash: SharedModel = {
  id: '01a06dd7-67ee-75be-b957-2b746271c49d',
  name: 'DeepSeek V4.1 Flash',
  provider: 'tinfoil',
  model: 'deepseek-v4-1-flash',
  isSystem: 1,
  enabled: 1,
  isConfidential: 1,
  contextWindow: 1_048_576,
  toolUsage: 1,
  startWithReasoning: 0,
  supportsParallelToolCalls: 0,
  deletedAt: null,
  url: null,
  defaultHash: null,
  vendor: 'deepseek',
  description: 'Fast, low-cost confidential chat with image support',
  userId: null,
}

export const defaultModelId = defaultModelDeepSeekV41Flash.id

export const defaultModelGlm53: SharedModel = {
  id: '019e7580-2b0e-719c-a43f-d2b56e7f31b4',
  name: 'GLM 5.3',
  // `provider` is the internal transport. The UI presents system-managed
  // Tinfoil models as Thunderbolt so infrastructure does not leak into branding.
  provider: 'tinfoil',
  model: 'glm-5-3',
  isSystem: 1,
  enabled: 1,
  isConfidential: 1,
  contextWindow: 131072,
  toolUsage: 1,
  startWithReasoning: 0,
  supportsParallelToolCalls: 0,
  deletedAt: null,
  url: null,
  defaultHash: null,
  vendor: 'zhipu',
  description: 'Confidential chat via Thunderbolt',
  userId: null,
}

export const defaultModelKimiK31Pro: SharedModel = {
  id: '01a20a11-f788-72b9-910e-f1bbdf4d5e93',
  name: 'Kimi K3.1 Pro',
  provider: 'tinfoil',
  model: 'kimi-k3-1-pro',
  isSystem: 1,
  enabled: 1,
  isConfidential: 1,
  contextWindow: 262_144,
  toolUsage: 1,
  startWithReasoning: 0,
  supportsParallelToolCalls: 0,
  deletedAt: null,
  url: null,
  defaultHash: null,
  vendor: 'moonshotai',
  description: 'Confidential coding and agentic work with image support',
  userId: null,
}

/**
 * Array of all default models for iteration. Order = display order in the
 * "Provided" group of the model picker. Reorder freely — but bump
 * `defaultModelsVersion` when you do.
 *
 * `cleanupRemovedDefaults` soft-deletes unedited copies of models absent
 * from this list. User-edited copies survive but may reference unavailable
 * upstream models and return errors when used.
 * The backend accepts `glm-5-2`, `deepseek-v4-flash` and `glm-5-3-flash` for older clients.
 */
export const defaultModels: ReadonlyArray<SharedModel> = [
  defaultModelOpus55,
  defaultModelDeepSeekV41Flash,
  defaultModelGlm53,
  defaultModelKimiK31Pro,
] as const

/**
 * Image support of every shipped default, keyed by default id. Declared rather
 * than detected because the CLI can't detect it; the app uses it to skip
 * detection. The backend ships it beside the rows in `/v1/config`, picked by
 * `defaultModelsVersion` like them, so changing an entry needs a version bump.
 * `models.test.ts` fails if a default ships without an entry.
 */
export const defaultModelImageSupport: Readonly<Record<string, ImageSupport>> = {
  [defaultModelOpus55.id]: 'supported',
  [defaultModelDeepSeekV41Flash.id]: 'supported',
  [defaultModelGlm53.id]: 'unsupported',
  [defaultModelKimiK31Pro.id]: 'supported',
}

/**
 * Monotonic version of the shipped defaults. Bump every time `defaultModels`
 * changes in any way. `/config` ships the org models rows at this version until
 * an admin changes a model, then at the epoch of the latest change. An added
 * slug needs the bump; an edit to an existing slug reaches only new deployments,
 * since the seed never rewrites a row. The
 * reconciler uses the version as the ordering signal to
 * decide which device's defaults win in a multi-device sync group:
 * a device only overwrites existing rows when its picked defaults version is
 * strictly newer than the highest ever applied on this account.
 *
 * The paired snapshot test in `models.test.ts` fails on any change to this
 * file's defaults without a matching version bump.
 */
export const defaultModelsVersion = 12
