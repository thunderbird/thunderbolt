/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock } from 'bun:test'
import { forgetCachedPreviews, loadCachedPreview, type PreviewCacheDeps } from './cached-preview'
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
    forget: mock(failing.forget ? fail : async () => {}),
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

/** A promise and the function that settles it, so a test can act while a step is pending. */
const deferred = <T>() => {
  const settle: { resolve?: (value: T) => void } = {}
  const promise = new Promise<T>((resolve) => {
    settle.resolve = resolve
  })
  return { promise, resolve: (value: T) => settle.resolve?.(value) }
}

/** Let the loader's pending awaits run up to its next unsettled step. */
const flush = async () => {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve()
  }
}

// The deleted-id set outlives a test, and CI reruns changed tests in one process, so each test deletes a fresh id.
describe('deleting a chat while its preview loads', () => {
  it('does not cache a result that arrives after the deletion', async () => {
    const deletedMessage = crypto.randomUUID()
    const deps = createDeps()
    const request = deferred<Blob>()

    const loading = loadCachedPreview('images', url, deletedMessage, () => request.promise, undefined, asDeps(deps))
    await flush()
    await forgetCachedPreviews([deletedMessage], deps)
    request.resolve(small)

    expect(await loading).toBe(small)
    expect(deps.write).not.toHaveBeenCalled()
  })

  it('does not remember a failure that arrives after the deletion', async () => {
    const deletedMessage = crypto.randomUUID()
    const deps = createDeps()
    const request = deferred<void>()
    const load = async (): Promise<Blob> => {
      await request.promise
      throw new PreviewUnavailableError()
    }

    const loading = loadCachedPreview('images', url, deletedMessage, load, undefined, asDeps(deps))
    await flush()
    await forgetCachedPreviews([deletedMessage], deps)
    request.resolve()

    await expect(loading).rejects.toBeInstanceOf(PreviewUnavailableError)
    expect(deps.markUnavailable).not.toHaveBeenCalled()
  })

  it('clears a write that was already under way when the chat was deleted', async () => {
    const deletedMessage = crypto.randomUUID()
    const deps = createDeps()
    const write = deferred<void>()
    const writeStarted = deferred<void>()
    deps.write.mockImplementation(() => {
      writeStarted.resolve()
      return write.promise
    })

    const loading = loadCachedPreview('images', url, deletedMessage, async () => small, undefined, asDeps(deps))
    await Promise.race([writeStarted.promise, loading])
    expect(deps.write).toHaveBeenCalled()
    await forgetCachedPreviews([deletedMessage], deps)
    write.resolve()
    await loading

    expect(deps.forget).toHaveBeenCalledTimes(2)
    expect(deps.forget).toHaveBeenLastCalledWith([deletedMessage])
  })

  it('leaves other messages free to cache', async () => {
    const deps = createDeps()
    await forgetCachedPreviews([crypto.randomUUID()], deps)

    await loadCachedPreview('images', url, 'message-still-live', async () => small, undefined, asDeps(deps))

    expect(deps.write).toHaveBeenCalledWith('images', url, 'message-still-live', small)
    expect(deps.forget).toHaveBeenCalledTimes(1)
  })
})
