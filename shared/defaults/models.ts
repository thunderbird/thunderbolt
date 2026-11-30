/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { hashValues } from '../lib/hash'

/**
 * Shape of a shipped model default. Structurally a subset of the frontend
 * `Model` type (`src/types.ts`) — `SharedModel` intentionally omits the user's
 * `reasoningEffort`, so catalog updates preserve it, and `apiKey`,
 * which is a runtime concern (populated by the DAL from a LEFT JOIN with the
 * local-only `models_secrets` table) and must never traverse the wire. That
 * omission also makes the public `/config` endpoint structurally incapable of
 * leaking an API key even if a future server-shipped payload got sloppy.
 *
 * A compile-time assignability check in `src/types.ts` guards against silent
 * drift when the frontend `Model` gains new required fields.
 */
export type SharedModel = {
  id: string
  provider: 'openai' | 'custom' | 'openrouter' | 'thunderbolt' | 'anthropic' | 'tinfoil' | 'otari'
  name: string
  model: string
  url: string | null
  isSystem: number | null
  enabled: number
  toolUsage: number
  isConfidential: number
  startWithReasoning: number
  supportsParallelToolCalls: number
  contextWindow: number | null
  deletedAt: string | null
  defaultHash: string | null
  vendor: string | null
  description: string | null
  userId: string | null
}

/**
 * Compute hash of user-editable fields for a model.
 * Includes deletedAt to treat soft-delete as a user configuration choice.
 */
export const hashModel = (model: SharedModel): string => {
  return hashValues([
    model.name,
    model.provider,
    model.model,
    model.url,
    model.isSystem,
    model.enabled,
    model.toolUsage,
    model.isConfidential,
    model.startWithReasoning,
    model.supportsParallelToolCalls,
    model.contextWindow,
    model.deletedAt,
  ])
}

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

/** Whether a model reads image attachments. */
export const imageSupportValues = ['supported', 'unsupported'] as const

export type ImageSupport = (typeof imageSupportValues)[number]

/** The model fields that decide image support. The row id is excluded on purpose:
 *  editing a row's URL or model slug points it at a different model. */
export type ImageSupportModel = Pick<SharedModel, 'provider' | 'model' | 'url' | 'vendor'>

/** A models lineup with its image-support declarations, keyed by row id: the
 *  bundled defaults, or a newer set the backend ships in `/v1/config`. */
export type ImageSupportLineup = {
  data: ReadonlyArray<ImageSupportModel & Pick<SharedModel, 'id'>>
  imageSupport: Readonly<Record<string, ImageSupport>>
}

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

/** Vendors whose Thunderbolt-hosted models all accept images. */
const imageCapableManagedVendors: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google'])

/**
 * Image support known without asking anyone: the lineup's declarations (applied to
 * any row on the same provider and model slug), every Claude model on the native
 * Anthropic provider, and Thunderbolt-hosted models from vision vendors. A lineup
 * row without a declaration falls through to the other rules. Everything else
 * needs detection, which only the app can do.
 */
export const staticImageSupport = (model: ImageSupportModel, lineup: ImageSupportLineup): ImageSupport | undefined => {
  const shipped = lineup.data.find(
    (candidate) => candidate.provider === model.provider && candidate.model === model.model,
  )
  const declared = shipped && lineup.imageSupport[shipped.id]
  if (declared) {
    return declared
  }
  if (model.provider === 'anthropic') {
    return 'supported'
  }
  if (model.provider === 'thunderbolt' && model.vendor && imageCapableManagedVendors.has(model.vendor)) {
    return 'supported'
  }
  return undefined
}

/**
 * Whether to send images to a model when support can't be detected and a blocked
 * image can't be explained, as in the CLI: only to models known to read them.
 * The app detects the rest instead, and strips only models known not to.
 */
export const isKnownToReadImages = (model: ImageSupportModel, lineup: ImageSupportLineup): boolean =>
  staticImageSupport(model, lineup) === 'supported'

/**
 * Monotonic version of the shipped defaults. Bump every time `defaultModels`
 * changes in any way. The reconciler uses this as the ordering signal to
 * decide which device's defaults win in a multi-device sync group:
 * a device only overwrites existing rows when its picked defaults version is
 * strictly newer than the highest ever applied on this account.
 *
 * The paired snapshot test in `models.test.ts` fails on any change to this
 * file's defaults without a matching version bump.
 */
export const defaultModelsVersion = 12
