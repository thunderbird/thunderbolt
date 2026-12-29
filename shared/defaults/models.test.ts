/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { hashValues } from '../lib/hash'
import {
  defaultModelDeepSeekV41Flash,
  defaultModelId,
  defaultModelImageSupport,
  defaultModelOpus55,
  defaultModels,
  defaultModelsVersion,
} from './models'
import { hashModel, imageSupportValues } from '../models'

/**
 * Snapshot pinning the shipped defaults to their declared version. When you
 * change any default model (add/remove/edit/reorder), this test fails.
 *
 * Fix it in this order:
 *   1. Bump `defaultModelsVersion` in `shared/defaults/models.ts`.
 *   2. Update `expected` below to match the actual values from the failure.
 *
 * The version is the ordering signal reconcile uses to decide who owns the
 * newest defaults across devices. Changing defaults without bumping
 * the version breaks that ordering silently.
 */
const computeSnapshotHash = () =>
  defaultModels.map((model, index) => `${index}:${model.id}:${hashModel(model)}`).join('|')

// `hashModel` deliberately hashes only user-editable fields (it drives the
// user-edit detection in reconciliation), so it is blind to metadata like
// `vendor`, `description` and image support. Hash those separately here so a
// metadata-only defaults change still trips the snapshot and gets its version bump.
const computeMetadataHash = () =>
  defaultModels
    .map(
      (model, index) =>
        `${index}:${hashValues([model.vendor, model.description, defaultModelImageSupport[model.id] ?? null])}`,
    )
    .join('|')

const expected = {
  version: 13,
  hash: '0:01a06dd7-67ee-75be-b957-2b746271c49d:-bs87m1|1:019af08a-c27b-7074-8aac-95315d1ef3fd:-8jt8am|2:019e7580-2b0e-719c-a43f-d2b56e7f31b4:-mx717t|3:01a20a11-f788-72b9-910e-f1bbdf4d5e93:-jz4q51',
  metadataHash: '0:-v53uf0|1:-5cyn16|2:-bj1ngs|3:-2spwy8',
}

describe('defaultModels version snapshot', () => {
  test('selects confidential Flash by default', () => {
    expect(defaultModelId).toBe(defaultModelDeepSeekV41Flash.id)
  })

  test('serves the default model first', () => {
    expect(defaultModels[0].id).toBe(defaultModelId)
  })

  test('preserves the confidential Flash row identity', () => {
    expect(defaultModelDeepSeekV41Flash).toMatchObject({
      id: '01a06dd7-67ee-75be-b957-2b746271c49d',
      provider: 'tinfoil',
      model: 'deepseek-v4-1-flash',
      isSystem: 1,
      isConfidential: 1,
      vendor: 'deepseek',
      contextWindow: 1_048_576,
      toolUsage: 1,
      supportsParallelToolCalls: 0,
      startWithReasoning: 0,
    })
    expect(defaultModels.some(({ id }) => id === '019f227e-d640-727d-ba12-d51bd7d0a3d6')).toBe(false)
  })

  test('ships Opus 5.5 as the sole model using its canonical id', () => {
    expect(defaultModelOpus55).toMatchObject({
      id: '019af08a-c27b-7074-8aac-95315d1ef3fd',
      name: 'Opus 5.5',
      provider: 'thunderbolt',
      model: 'opus-5-5',
      vendor: 'anthropic',
      contextWindow: 1_000_000,
      isSystem: 1,
      enabled: 1,
      toolUsage: 1,
      supportsParallelToolCalls: 1,
      isConfidential: 0,
    })
    expect(defaultModels.filter(({ id }) => id === defaultModelOpus55.id)).toEqual([defaultModelOpus55])
  })

  test('version and content are in sync — read the file header if this fails', () => {
    expect({
      version: defaultModelsVersion,
      hash: computeSnapshotHash(),
      metadataHash: computeMetadataHash(),
    }).toEqual(expected)
  })

  test('ships complete public presentation metadata for every managed model', () => {
    for (const model of defaultModels) {
      expect(model.name).not.toBe('')
      expect(model.description).not.toBeNull()
      expect(model.vendor).not.toBeNull()
      expect(model.contextWindow).toBeGreaterThan(0)
    }
  })

  test('declares image support for every shipped default (the CLI can’t detect it)', () => {
    for (const model of defaultModels) {
      expect({
        model: model.model,
        supported: imageSupportValues.includes(defaultModelImageSupport[model.id]),
      }).toEqual({
        model: model.model,
        supported: true,
      })
    }
  })
})
