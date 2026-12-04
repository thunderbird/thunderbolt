/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { loadCachedPreviewImage } from './cached-image'

const url = 'https://example.com/photo.jpg'
const original = new Blob(['original'], { type: 'image/jpeg' })
const small = new Blob(['small'], { type: 'image/webp' })
const unusedFetch = async () => new Response(null)

/** Stub steps: an empty cache, a download that returns `original`, a resize that returns `small`. */
const createDeps = (overrides: Partial<Parameters<typeof loadCachedPreviewImage>[3]> = {}) => ({
  readCache: mock(async (_url: string): Promise<Blob | null> => null),
  writeCache: mock(async (_url: string, _blob: Blob) => {}),
  download: mock(async () => original),
  shrink: mock(async (_blob: Blob) => small),
  ...overrides,
})

describe('loadCachedPreviewImage', () => {
  it('returns a cached thumbnail without downloading', async () => {
    const deps = createDeps({ readCache: mock(async () => small) })

    expect(await loadCachedPreviewImage(url, unusedFetch, undefined, deps)).toBe(small)
    expect(deps.download).not.toHaveBeenCalled()
    expect(deps.writeCache).not.toHaveBeenCalled()
  })

  it('downloads, shrinks, and caches the thumbnail on a miss', async () => {
    const deps = createDeps()

    expect(await loadCachedPreviewImage(url, unusedFetch, undefined, deps)).toBe(small)
    expect(deps.download).toHaveBeenCalledWith(url, unusedFetch, undefined)
    expect(deps.shrink).toHaveBeenCalledWith(original)
    expect(deps.writeCache).toHaveBeenCalledWith(url, small)
  })

  it('still downloads when the cache cannot be read', async () => {
    const deps = createDeps({ readCache: mock(async () => Promise.reject(new Error('IndexedDB unavailable'))) })

    expect(await loadCachedPreviewImage(url, unusedFetch, undefined, deps)).toBe(small)
    expect(deps.download).toHaveBeenCalled()
  })

  it('still shows the image when the cache write fails', async () => {
    const deps = createDeps({ writeCache: mock(async () => Promise.reject(new Error('Quota exceeded'))) })

    expect(await loadCachedPreviewImage(url, unusedFetch, undefined, deps)).toBe(small)
  })

  it('does not download once the card has cancelled the load', async () => {
    const controller = new AbortController()
    controller.abort()
    const deps = createDeps()

    await expect(loadCachedPreviewImage(url, unusedFetch, controller.signal, deps)).rejects.toThrow()
    expect(deps.download).not.toHaveBeenCalled()
  })

  it('does not cache a failed download', async () => {
    const deps = createDeps({ download: mock(async () => Promise.reject(new Error('Preview image unavailable'))) })

    await expect(loadCachedPreviewImage(url, unusedFetch, undefined, deps)).rejects.toThrow('Preview image unavailable')
    expect(deps.writeCache).not.toHaveBeenCalled()
  })
})
