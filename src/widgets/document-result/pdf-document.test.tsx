/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { act, renderHook } from '@testing-library/react'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import { fakeDocumentFonts } from '@/test-utils/pdf-fakes'
import { getClock } from '@/testing-library'
import { createPdfPageQueue, pdfWorkerBackstopMs, usePdfDocumentOptions } from './pdf-document'

/** A worker and a renderer the hook owns, and the hook rendered with them. */
const rendered = () => {
  const worker = { promise: Promise.resolve(), destroy: mock(() => {}) }
  const renderer = { terminate: mock(() => {}) }
  const createWorker = () => worker
  const createRenderer = () => renderer
  return { worker, renderer, ...renderHook(() => usePdfDocumentOptions(createWorker, createRenderer)) }
}

/** A loaded document whose clean-up settles with `cleanUp`. */
const loadedPdf = (cleanUp: Promise<void>) => ({ loadingTask: { docId: 'd9', destroy: () => cleanUp } })

describe('usePdfDocumentOptions', () => {
  beforeEach(() => {
    fakeDocumentFonts()
  })
  afterEach(() => {
    Reflect.deleteProperty(document, 'fonts')
  })

  test("gives the document the app's limits, and a worker and a renderer of its own", () => {
    const { result, worker, renderer } = rendered()

    expect(result.current.options).toEqual({ ...pdfDocumentOptions, worker, renderer })
  })

  test('stops the worker once the loaded document has cleaned up, which unloads its fonts', async () => {
    const { result, worker, unmount } = rendered()
    const cleanUp = Promise.withResolvers<void>()
    act(() => result.current.onLoad(loadedPdf(cleanUp.promise)))

    unmount()
    await getClock().tickAsync(0)
    expect(worker.destroy).not.toHaveBeenCalled()
    cleanUp.resolve()
    await getClock().tickAsync(0)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })

  test('stops the renderer as soon as the document unmounts, while its worker is still busy', async () => {
    const { result, renderer, unmount } = rendered()
    act(() => result.current.onLoad(loadedPdf(new Promise<void>(() => {}))))

    unmount()
    await getClock().tickAsync(0)

    expect(renderer.terminate).toHaveBeenCalledTimes(1)
  })

  test('stops a worker that never answers the clean-up after 10 seconds', async () => {
    const { result, worker, unmount } = rendered()
    act(() => result.current.onLoad(loadedPdf(new Promise<void>(() => {}))))

    unmount()
    await getClock().tickAsync(pdfWorkerBackstopMs - 1)
    expect(worker.destroy).not.toHaveBeenCalled()
    await getClock().tickAsync(1)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })

  test("unloads the document's fonts, and only its own, when its worker never answers the clean-up", async () => {
    const fonts = fakeDocumentFonts('g_d9_f1', 'g_d9_sf2', 'g_d90_f1')
    const { result, unmount } = rendered()
    act(() => result.current.onLoad(loadedPdf(new Promise<void>(() => {}))))

    unmount()
    await getClock().tickAsync(pdfWorkerBackstopMs)

    expect(fonts.families()).toEqual(['g_d90_f1'])
  })

  test('a renderer that fails to start leaves no worker running', () => {
    const worker = { promise: Promise.resolve(), destroy: mock(() => {}) }
    const createWorker = mock(() => worker)
    const createRenderer = (): { terminate(): void } => {
      throw new Error('Workers are not available')
    }

    expect(() => renderHook(() => usePdfDocumentOptions(createWorker, createRenderer))).toThrow(
      'Workers are not available',
    )
    expect(worker.destroy.mock.calls.length).toBe(createWorker.mock.calls.length)
  })

  test("a clean-up that fails still stops the worker and unloads the document's fonts", async () => {
    const fonts = fakeDocumentFonts('g_d9_f1', 'g_d90_f1')
    const { result, worker, unmount } = rendered()
    const failing = {
      loadingTask: {
        docId: 'd9',
        destroy: async () => {
          throw new Error('The clean-up failed')
        },
      },
    }
    act(() => result.current.onLoad(failing))

    unmount()
    await getClock().tickAsync(0)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
    expect(fonts.families()).toEqual(['g_d90_f1'])
  })

  test('stops the worker of a document that never loaded as soon as it unmounts', async () => {
    const { worker, unmount } = rendered()

    unmount()
    await getClock().tickAsync(0)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })

  test('a worker stopped before any document used it leaves no unhandled rejection', async () => {
    const onUnhandled = mock(() => {})
    process.on('unhandledRejection', onUnhandled)
    // Like pdfjs's worker, which fails its promise when it is stopped before it is ready.
    const ready = Promise.withResolvers<void>()
    const worker = { promise: ready.promise, destroy: mock(() => ready.reject(new Error('Worker was destroyed'))) }
    const createWorker = () => worker
    const createRenderer = () => ({ terminate: () => {} })
    const { unmount } = renderHook(() => usePdfDocumentOptions(createWorker, createRenderer))

    unmount()
    await getClock().tickAsync(0)
    await new Promise((resolve) => setImmediate(resolve))
    process.off('unhandledRejection', onUnhandled)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
    expect(onUnhandled).not.toHaveBeenCalled()
  })
})

describe('createPdfPageQueue', () => {
  test('logs a job that fails and still runs the jobs after it, in order', async () => {
    const logged = spyOn(console, 'error')
    const queue = createPdfPageQueue()
    const failure = new Error('A page callback threw')
    const ran: string[] = []
    const done = Promise.withResolvers<void>()

    queue(async () => {
      ran.push('first')
      throw failure
    })
    queue(async () => {
      ran.push('second')
    })
    queue(async () => done.resolve())
    await done.promise

    expect(ran).toEqual(['first', 'second'])
    expect(logged.mock.calls).toEqual([['Drawing or reading a PDF page failed', failure]])
    logged.mockRestore()
  })
})
