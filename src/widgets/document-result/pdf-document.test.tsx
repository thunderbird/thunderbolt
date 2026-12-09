/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, mock, test } from 'bun:test'
import { act, renderHook } from '@testing-library/react'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import { getClock } from '@/testing-library'
import { pdfWorkerBackstopMs, usePdfDocumentOptions } from './pdf-document'

/** A worker the hook owns, and the hook rendered with it. */
const rendered = () => {
  const worker = { destroy: mock(() => {}) }
  const createWorker = () => worker
  return { worker, ...renderHook(() => usePdfDocumentOptions(createWorker)) }
}

describe('usePdfDocumentOptions', () => {
  test("gives the document the app's limits and a worker of its own", () => {
    const { result, worker } = rendered()

    expect(result.current.options).toEqual({ ...pdfDocumentOptions, worker })
  })

  test('stops the worker once the loaded document has cleaned up, which unloads its fonts', async () => {
    const { result, worker, unmount } = rendered()
    const cleanUp = Promise.withResolvers<void>()
    act(() => result.current.onLoad({ loadingTask: { destroy: () => cleanUp.promise } }))

    unmount()
    await getClock().tickAsync(0)
    expect(worker.destroy).not.toHaveBeenCalled()
    cleanUp.resolve()
    await getClock().tickAsync(0)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })

  test('stops a worker that never answers the clean-up after 10 seconds', async () => {
    const { result, worker, unmount } = rendered()
    act(() => result.current.onLoad({ loadingTask: { destroy: () => new Promise<void>(() => {}) } }))

    unmount()
    await getClock().tickAsync(pdfWorkerBackstopMs - 1)
    expect(worker.destroy).not.toHaveBeenCalled()
    await getClock().tickAsync(1)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })

  test('stops the worker of a document that never loaded as soon as it unmounts', async () => {
    const { worker, unmount } = rendered()

    unmount()
    await getClock().tickAsync(0)

    expect(worker.destroy).toHaveBeenCalledTimes(1)
  })
})
