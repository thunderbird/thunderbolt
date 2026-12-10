/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { PDFDocument } from 'pdf-lib'
import * as pdfjs from 'pdfjs-dist'
import { pdfDocumentOptions } from '@/files/pdf-limits'
import type { StoredFile } from '@/lib/file-blob-storage'
import { stubAppServer } from '@/test-utils/app-server'
import { fakeDocumentFonts, fakeWorkers, pdfAssetOptions } from '@/test-utils/pdf-fakes'
import { getClock } from '@/testing-library'
import { type OpenPdf, openPdf, pdfReadTimeoutMs, readPdf } from './load-pdfjs'

const file: StoredFile = {
  id: 'pdf',
  filename: 'document.pdf',
  mimeType: 'application/pdf',
  size: 3,
  createdAt: 0,
  blob: new Blob(['pdf']),
}

/** An `open` handing over `document`, with its close and stop recorded. */
const opening = <Doc>(document: Promise<Doc>) => {
  const close = mock(async () => {})
  const stop = mock(async () => {})
  const open: OpenPdf<Doc> = async () => ({ document, close, stop })
  return { open, close, stop }
}

/** A read that never finishes, like a page that takes forever to draw. */
const neverDone = () => new Promise<never>(() => {})

describe('openPdf', () => {
  const workers = fakeWorkers()

  beforeAll(async () => {
    // Under bun pdfjs runs its worker on this thread. Handing it the worker module skips loading the app's worker URL,
    // which only Vite resolves.
    Object.assign(globalThis, { pdfjsWorker: await import('pdfjs-dist/build/pdf.worker.mjs') })
  })
  // The app's server answers the check made before pdfjs is imported.
  beforeEach(() => {
    stubAppServer()
    workers.install()
    fakeDocumentFonts()
  })
  afterEach(() => {
    workers.restore()
    Reflect.deleteProperty(document, 'fonts')
    mock.restore()
  })

  const onePagePdf = async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    // pdf-lib yields to a timer between objects unless told not to, and the test's timers are fake.
    return (await doc.save({ objectsPerTick: Infinity })).slice().buffer
  }

  test("opens the PDF in a worker and a renderer of its own, with the app's limits", async () => {
    const getDocument = spyOn(pdfjs, 'getDocument')
    const data = await onePagePdf()

    const pdf = await openPdf(data)

    expect((await pdf.document).numPages).toBe(1)
    expect(workers.started).toHaveLength(1)
    expect(getDocument).toHaveBeenCalledWith({
      data,
      worker: expect.any(pdfjs.PDFWorker),
      renderer: workers.started[0],
      ...pdfDocumentOptions,
    })
    await pdf.close()
  })

  test("asks for pdfjs's fonts, character maps, image decoders and colour profiles from the app's own server", async () => {
    const getDocument = spyOn(pdfjs, 'getDocument')

    const pdf = await openPdf(await onePagePdf())
    await pdf.document

    expect(getDocument.mock.calls[0][0]).toMatchObject(pdfAssetOptions)
    await pdf.close()
  })

  test('closing ends the task, then stops the worker and the renderer, which the task does not own', async () => {
    const destroy = spyOn(pdfjs.PDFWorker.prototype, 'destroy')
    const pdf = await openPdf(await onePagePdf())
    await pdf.document

    await pdf.close()

    expect(destroy).toHaveBeenCalledTimes(1)
    expect(workers.started).toHaveLength(1)
    expect(workers.started[0].terminate).toHaveBeenCalledTimes(1)
  })

  test('stopping a PDF whose worker is free ends the task, then stops the worker and the renderer', async () => {
    const destroy = spyOn(pdfjs.PDFWorker.prototype, 'destroy')
    const pdf = await openPdf(await onePagePdf())
    await pdf.document

    await pdf.stop()

    expect(destroy).toHaveBeenCalledTimes(1)
    expect(workers.started).toHaveLength(1)
    expect(workers.started[0].terminate).toHaveBeenCalledTimes(1)
  })

  describe('a read stopped at the time limit', () => {
    /**
     * pdfjs with a PDF whose fonts are loaded on this page, next to another document's font. Its clean-up unloads its
     * fonts once its worker answers. A worker that was stopped, or is `busy`, never answers.
     */
    const fakePdfjs = ({ busy }: { busy: boolean }) => {
      const fonts = fakeDocumentFonts('g_d90_f1')
      const worker = { stopped: false }
      spyOn(pdfjs.PDFWorker, 'create').mockReturnValue(
        Object.create(null, { destroy: { value: () => (worker.stopped = true) } }),
      )
      spyOn(pdfjs, 'getDocument').mockImplementation(() => {
        const unloadFonts = fonts.add('g_d9_f1')
        return Object.create(null, {
          docId: { value: 'd9' },
          // A busy worker never hands over the document.
          promise: { value: busy ? neverDone() : Promise.resolve('doc') },
          destroy: {
            value: async () => {
              await Promise.resolve()
              if (busy || worker.stopped) {
                await neverDone()
              }
              unloadFonts()
            },
          },
        })
      })
      return { fonts, worker }
    }

    const readUntilStopped = async () => {
      const pdf = await openPdf(new ArrayBuffer(8))
      const reading = readPdf(file, async () => pdf, neverDone)
      reading.catch(() => {})
      await getClock().tickAsync(0)
      await getClock().tickAsync(pdfReadTimeoutMs)
      await expect(reading).rejects.toThrow('Reading this PDF took over 30 seconds, the limit, so it was stopped.')
      // The clean-up gets a second to finish.
      await getClock().tickAsync(1_000)
    }

    test("leaves none of the PDF's fonts behind, and only its own, when its worker answers the clean-up", async () => {
      const { fonts, worker } = fakePdfjs({ busy: false })

      await readUntilStopped()

      expect(fonts.families()).toEqual(['g_d90_f1'])
      expect(worker.stopped).toBe(true)
    })

    test("leaves none of the PDF's fonts behind, and only its own, when its worker never answers", async () => {
      const { fonts, worker } = fakePdfjs({ busy: true })

      await readUntilStopped()

      expect(fonts.families()).toEqual(['g_d90_f1'])
      expect(worker.stopped).toBe(true)
    })

    test('stops the renderer, ending any page it was still drawing', async () => {
      fakePdfjs({ busy: true })

      await readUntilStopped()

      expect(workers.started).toHaveLength(1)
      expect(workers.started[0].terminate).toHaveBeenCalledTimes(1)
    })
  })
})

describe('readPdf', () => {
  test('closes the document once the read is done, and never stops its worker', async () => {
    const { open, close, stop } = opening(Promise.resolve('doc'))

    expect(await readPdf(file, open, async (doc) => `read ${doc}`)).toBe('read doc')
    expect(close).toHaveBeenCalledTimes(1)
    expect(stop).not.toHaveBeenCalled()
  })

  test('closes the document when the read fails, and keeps its error', async () => {
    const { open, close } = opening(Promise.resolve('doc'))
    const error = new Error('page failed')

    await expect(
      readPdf(file, open, async () => {
        throw error
      }),
    ).rejects.toBe(error)
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('closes the document when it fails to open, and keeps the error', async () => {
    const error = new Error('Invalid PDF structure.')
    const rejected = Promise.reject(error)
    rejected.catch(() => {})
    const { open, close } = opening(rejected)

    await expect(readPdf(file, open, async () => 'never')).rejects.toBe(error)
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('stops the worker of a PDF still being read after 30 seconds, and tells the model why', async () => {
    const { open, close, stop } = opening(neverDone())
    const reading = readPdf(file, open, async () => 'never')
    reading.catch(() => {})
    // Let the file's bytes load, which starts the time limit.
    await getClock().tickAsync(0)
    await getClock().tickAsync(pdfReadTimeoutMs - 1)
    expect(stop).not.toHaveBeenCalled()

    await getClock().tickAsync(1)

    await expect(reading).rejects.toThrow('Reading this PDF took over 30 seconds, the limit, so it was stopped.')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
  })

  test('stops the worker when closing a failed read is still waiting on it at 30 seconds, and keeps the error', async () => {
    const stop = mock(async () => {})
    const open: OpenPdf<string> = async () => ({
      document: Promise.resolve('doc'),
      close: () => new Promise<never>(() => {}),
      stop,
    })
    const error = new Error('render failed')
    const reading = readPdf(file, open, async () => {
      throw error
    })
    reading.catch(() => {})
    await getClock().tickAsync(0)
    expect(stop).not.toHaveBeenCalled()

    await getClock().tickAsync(pdfReadTimeoutMs)

    await expect(reading).rejects.toBe(error)
    expect(stop).toHaveBeenCalledTimes(1)
  })
})
