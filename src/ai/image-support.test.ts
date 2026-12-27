/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigStore } from '@/api/config-store'
import { defaultModelDeepSeekV41Flash } from '@shared/defaults/models'
import { type ImageSupportModel } from '@shared/models'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import {
  clearImageSupportCache,
  getCachedImageSupport,
  getKnownImageSupport,
  setCachedImageSupport,
} from './image-support'

const model = (overrides: Partial<ImageSupportModel> = {}): ImageSupportModel => ({
  provider: 'custom',
  model: 'llava',
  url: 'http://localhost:11434/v1',
  vendor: null,
  ...overrides,
})

describe('image support cache', () => {
  beforeEach(() => {
    clearImageSupportCache()
  })

  it('round-trips a detection result', () => {
    setCachedImageSupport(model(), 'supported')
    expect(getCachedImageSupport(model())).toBe('supported')
  })

  it('keys results by endpoint and model slug', () => {
    setCachedImageSupport(model(), 'unsupported')
    expect(getCachedImageSupport(model({ model: 'llama3' }))).toBeUndefined()
    expect(getCachedImageSupport(model({ url: 'http://localhost:1234/v1' }))).toBeUndefined()
    expect(getCachedImageSupport(model({ provider: 'openai' }))).toBeUndefined()
  })

  it('keeps earlier results when recording a new one', () => {
    setCachedImageSupport(model(), 'supported')
    setCachedImageSupport(model({ model: 'llama3' }), 'unsupported')
    expect(getCachedImageSupport(model())).toBe('supported')
    expect(getCachedImageSupport(model({ model: 'llama3' }))).toBe('unsupported')
  })

  it('forgets everything on clear', () => {
    setCachedImageSupport(model(), 'supported')
    clearImageSupportCache()
    expect(getCachedImageSupport(model())).toBeUndefined()
  })

  it('ignores a corrupted or foreign stored value, and says so', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    localStorage.setItem('thunderbolt_image_support', '{not json')
    expect(getCachedImageSupport(model())).toBeUndefined()
    localStorage.setItem('thunderbolt_image_support', JSON.stringify({ anything: 'maybe' }))
    expect(getCachedImageSupport(model())).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(2)
    warn.mockRestore()
  })
})

describe('getKnownImageSupport', () => {
  beforeEach(() => {
    clearImageSupportCache()
  })

  it('prefers the fixed rules over a cached result', () => {
    const claude = model({ provider: 'anthropic', model: 'claude-sonnet-5', url: null })
    setCachedImageSupport(claude, 'unsupported')
    expect(getKnownImageSupport(claude)).toBe('supported')
  })

  it('falls back to the cache, then to unknown', () => {
    expect(getKnownImageSupport(model())).toBeUndefined()
    setCachedImageSupport(model(), 'unsupported')
    expect(getKnownImageSupport(model())).toBe('unsupported')
  })

  describe('with the config payload', () => {
    const declared = { ...defaultModelDeepSeekV41Flash, id: 'payload-only', model: 'kimi-k3' }

    afterEach(() => {
      useConfigStore.setState({ config: {} })
    })

    it('is unknown without a payload', () => {
      expect(getKnownImageSupport(declared)).toBeUndefined()
    })

    it('answers for a model only the payload declares', () => {
      useConfigStore.setState({
        config: {
          defaults: {
            models: {
              version: 2,
              defaultModelId: declared.id,
              data: [declared],
              imageSupport: { [declared.id]: 'supported' },
            },
          },
        },
      })
      expect(getKnownImageSupport(declared)).toBe('supported')
    })
  })
})
