/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { hashValues } from './lib/hash'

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

/** The `/config` models payload: the lineup, its default, and its image-support declarations keyed by row id. */
export type ConfigModels = {
  version: number
  /** The admin's pick when members can use it, else the first shipped model; absent when none ships. */
  defaultModelId?: string
  data: SharedModel[]
  imageSupport: Record<string, ImageSupport>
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

/** Whether a model reads image attachments. */
export const imageSupportValues = ['supported', 'unsupported'] as const

export type ImageSupport = (typeof imageSupportValues)[number]

/** The model fields that decide image support. The row id picks among lineup rows on the same
 *  provider and model, but never alone: editing a row's URL or model slug points it at a different model. */
export type ImageSupportModel = Pick<SharedModel, 'provider' | 'model' | 'url' | 'vendor'> & { id?: string }

/** A models lineup with its image-support declarations, keyed by row id: the
 *  set the backend ships in `/v1/config`, or the seed lineup in tests and tooling. */
export type ImageSupportLineup = {
  data: ReadonlyArray<ImageSupportModel & Pick<SharedModel, 'id'>>
  imageSupport: Readonly<Record<string, ImageSupport>>
}

/** Vendors whose Thunderbolt-hosted models all accept images. */
const imageCapableManagedVendors: ReadonlySet<string> = new Set(['anthropic', 'openai', 'google'])

/**
 * Image support known without asking anyone: the lineup's declarations (the row's own,
 * else any row on the same provider and model slug), every Claude model on the native
 * Anthropic provider, and Thunderbolt-hosted models from vision vendors. A lineup
 * row without a declaration falls through to the other rules. Everything else
 * needs detection, which only the app can do.
 */
export const staticImageSupport = (model: ImageSupportModel, lineup: ImageSupportLineup): ImageSupport | undefined => {
  const sameModel = (candidate: ImageSupportModel) =>
    candidate.provider === model.provider && candidate.model === model.model
  const shipped =
    lineup.data.find((candidate) => candidate.id === model.id && sameModel(candidate)) ?? lineup.data.find(sameModel)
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
