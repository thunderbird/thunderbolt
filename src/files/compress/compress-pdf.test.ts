/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, mock, test } from 'bun:test'
import { PDFDocument } from 'pdf-lib'
import { getClock } from '@/testing-library'
import { compressPdf, compressPdfTimeoutMs, type CompressPdfReply, type CompressPdfWorker } from './compress-pdf'

/** A worker that answers `reply` when sent a PDF, or never answers without one. */
const fakeWorker = (reply?: CompressPdfReply) => {
  const worker: CompressPdfWorker = {
    onmessage: null,
    onerror: null,
    postMessage: mock(() => {
      if (reply) {
        worker.onmessage?.(new MessageEvent('message', { data: reply }))
      }
    }),
    terminate: mock(() => {}),
  }
  return worker
}

describe('compressPdf', () => {
  test('re-saves a PDF in a worker, keeping every page, when that makes it smaller', async () => {
    const doc = await PDFDocument.create()
    Array.from({ length: 300 }, () => doc.addPage())
    // pdf-lib yields to a timer between objects unless told not to, and the test's timers are fake.
    const original = new Blob([new Uint8Array(await doc.save({ useObjectStreams: false, objectsPerTick: Infinity }))])

    const compressed = await compressPdf(original)

    expect(compressed?.size).toBeLessThan(original.size)
    const reloaded = await PDFDocument.load(await compressed!.arrayBuffer(), { parseSpeed: Infinity })
    expect(reloaded.getPageCount()).toBe(300)
  })

  test('stops a worker still re-saving after 15 seconds, and fails so the original is kept', async () => {
    const worker = fakeWorker()
    const compressing = compressPdf(new Blob(['pdf']), () => worker)
    compressing.catch(() => {})
    await getClock().tickAsync(0)
    await getClock().tickAsync(compressPdfTimeoutMs - 1)
    expect(worker.terminate).not.toHaveBeenCalled()

    await getClock().tickAsync(1)

    await expect(compressing).rejects.toThrow('Compressing this PDF took over 15 seconds, so it was stopped.')
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  test('fails with the reason pdf-lib could not read the PDF, and stops the worker', async () => {
    const worker = fakeWorker({ error: 'Error: Failed to parse PDF document' })

    await expect(compressPdf(new Blob(['pdf']), () => worker)).rejects.toThrow('Failed to parse PDF document')
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })
})
