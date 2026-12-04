/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { loadCachedPreview, type PreviewCacheDeps } from './cached-preview'
import type { CachedPreview } from './preview-cache'
import { PreviewUnavailableError } from './preview-unavailable'

const url = 'https://example.com/photo.jpg'
const messageId = 'message-1'
const small = new Blob(['small'], { type: 'image/webp' })

/** Stub storage holding `cached` for every URL, recording writes. */
const createDeps = (
  cached: CachedPreview<Blob> = null,
  failing: Partial<Record<keyof PreviewCacheDeps, true>> = {},
) => {
  const fail = async () => Promise.reject(new Error('IndexedDB unavailable'))
  return {
    read: mock(failing.read ? fail : async () => cached),
    write: mock(failing.write ? fail : async () => {}),
    markUnavailable: mock(failing.markUnavailable ? fail : async () => {}),
  }
}

/** The stubs typed as the loader's deps. */
const asDeps = (deps: ReturnType<typeof createDeps>) => deps as unknown as PreviewCacheDeps

describe('loadCachedPreview', () => {
  it('returns a cached value without loading', async () => {
    const deps = createDeps({ status: 'hit', value: small })
    const load = mock(async () => small)

    expect(await loadCachedPreview('images', url, messageId, load, undefined, asDeps(deps))).toBe(small)
    expect(load).not.toHaveBeenCalled()
  })

  it('throws a remembered failure without loading', async () => {
    const deps = createDeps({ status: 'unavailable' })
    const load = mock(async () => small)

    await expect(loadCachedPreview('images', url, messageId, load, undefined, asDeps(deps))).rejects.toBeInstanceOf(
      PreviewUnavailableError,
    )
    expect(load).not.toHaveBeenCalled()
  })

  it('loads and caches the value on a miss', async () => {
    const deps = createDeps()

    expect(await loadCachedPreview('images', url, messageId, async () => small, undefined, asDeps(deps))).toBe(small)
    expect(deps.write).toHaveBeenCalledWith('images', url, messageId, small)
  })

  it('remembers a failure the publisher caused', async () => {
    const deps = createDeps()
    const load = async (): Promise<Blob> => Promise.reject(new PreviewUnavailableError())

    await expect(loadCachedPreview('images', url, messageId, load, undefined, asDeps(deps))).rejects.toBeInstanceOf(
      PreviewUnavailableError,
    )
    expect(deps.markUnavailable).toHaveBeenCalledWith('images', url, messageId)
    expect(deps.write).not.toHaveBeenCalled()
  })

  it('does not remember any other failure, such as a rate limit', async () => {
    const deps = createDeps()
    const load = async (): Promise<Blob> => Promise.reject(new Error('Preview request failed with status 429'))

    await expect(loadCachedPreview('images', url, messageId, load, undefined, asDeps(deps))).rejects.toThrow('429')
    expect(deps.markUnavailable).not.toHaveBeenCalled()
  })

  it('still loads when the cache cannot be read, and still returns when it cannot be written', async () => {
    const deps = createDeps(null, { read: true, write: true })

    expect(await loadCachedPreview('images', url, messageId, async () => small, undefined, asDeps(deps))).toBe(small)
  })

  it('does not load once the card has cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    const load = mock(async () => small)

    await expect(
      loadCachedPreview('images', url, messageId, load, controller.signal, asDeps(createDeps())),
    ).rejects.toThrow()
    expect(load).not.toHaveBeenCalled()
  })
})
