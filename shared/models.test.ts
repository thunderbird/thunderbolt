/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import {
  defaultModelDeepSeekV41Flash,
  defaultModelGlm53,
  defaultModelImageSupport,
  defaultModelKimiK31Pro,
  defaultModelOpus55,
  defaultModels,
} from './defaults/models'
import { isKnownToReadImages, type ImageSupportLineup, type ImageSupportModel, staticImageSupport } from './models'

describe('staticImageSupport', () => {
  const model = (overrides: Partial<ImageSupportModel>): ImageSupportModel => ({
    provider: 'custom',
    model: 'llava',
    url: 'http://localhost:11434/v1',
    vendor: null,
    ...overrides,
  })

  const bundled: ImageSupportLineup = { data: defaultModels, imageSupport: defaultModelImageSupport }

  test('answers for the shipped defaults from their declarations', () => {
    expect(staticImageSupport(defaultModelOpus55, bundled)).toBe('supported')
    expect(staticImageSupport(defaultModelDeepSeekV41Flash, bundled)).toBe('supported')
    expect(staticImageSupport(defaultModelGlm53, bundled)).toBe('unsupported')
    expect(staticImageSupport(defaultModelKimiK31Pro, bundled)).toBe('supported')
  })

  test('falls through to the other rules for a lineup row without a declaration', () => {
    const undeclared = { ...defaultModelOpus55, id: 'undeclared-default', model: 'opus-6' }
    const server: ImageSupportLineup = { data: [...defaultModels, undeclared], imageSupport: defaultModelImageSupport }
    expect(staticImageSupport(undeclared, server)).toBe('supported')
  })

  test('answers for a default only a newer server lineup knows', () => {
    const serverOnly = { ...defaultModelDeepSeekV41Flash, id: 'server-only-default', model: 'kimi-k3' }
    const server: ImageSupportLineup = {
      data: [...defaultModels, serverOnly],
      imageSupport: { ...defaultModelImageSupport, [serverOnly.id]: 'supported' },
    }
    expect(staticImageSupport(serverOnly, server)).toBe('supported')
    expect(staticImageSupport(serverOnly, bundled)).toBeUndefined()
  })

  test('prefers the row’s own declaration over another row on the same model', () => {
    const first = {
      ...defaultModelGlm53,
      id: 'org-row-a',
      provider: 'thunderbolt' as const,
      url: null,
      model: 'shared-id',
    }
    const second = { ...first, id: 'org-row-b' }
    const server: ImageSupportLineup = {
      data: [first, second],
      imageSupport: { [first.id]: 'unsupported', [second.id]: 'supported' },
    }
    expect(staticImageSupport(second, server)).toBe('supported')
    expect(staticImageSupport({ ...second, id: 'personal-row' }, server)).toBe('unsupported')
  })

  test('applies a default’s declaration to any row on the same provider and model', () => {
    // A user-added Tinfoil row (personal key, no vendor) serving the same upstream model.
    expect(staticImageSupport(model({ provider: 'tinfoil', model: 'glm-5-3', url: null }), bundled)).toBe('unsupported')
  })

  test('treats every native Anthropic model as reading images', () => {
    expect(staticImageSupport(model({ provider: 'anthropic', model: 'claude-sonnet-5', url: null }), bundled)).toBe(
      'supported',
    )
  })

  test('treats other Thunderbolt-hosted models from vision vendors as reading images', () => {
    expect(staticImageSupport(model({ provider: 'thunderbolt', model: 'gpt-5', vendor: 'openai' }), bundled)).toBe(
      'supported',
    )
  })

  test('isKnownToReadImages sends images only on a known "supported"', () => {
    expect(isKnownToReadImages(defaultModelDeepSeekV41Flash, bundled)).toBe(true)
    expect(isKnownToReadImages(defaultModelGlm53, bundled)).toBe(false)
    expect(isKnownToReadImages(model({}), bundled)).toBe(false)
  })

  test('leaves everything else to detection', () => {
    expect(staticImageSupport(model({}), bundled)).toBeUndefined()
    expect(
      staticImageSupport(model({ provider: 'thunderbolt', model: 'glm', vendor: 'zhipu' }), bundled),
    ).toBeUndefined()
    // A vendor only vouches for models Thunderbolt hosts; Tinfoil serves text-only models from vision vendors.
    expect(
      staticImageSupport(model({ provider: 'tinfoil', model: 'gpt-oss-120b', vendor: 'openai' }), bundled),
    ).toBeUndefined()
  })
})
