/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, mock, test } from 'bun:test'
import { zlibSync } from 'fflate'
import { type PDFContext, PDFDocument, PDFHexString, PDFName } from 'pdf-lib'
import { getClock } from '@/testing-library'
import { maxCompressiblePdfBytes } from './compress-attachment'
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

/** A PDF of 300 blank pages written without object streams, so re-saving it with them makes it smaller. */
const plainPdf = async (change: (doc: PDFDocument) => void = () => {}) => {
  const doc = await PDFDocument.create()
  Array.from({ length: 300 }, () => doc.addPage())
  change(doc)
  // pdf-lib yields to a timer between objects unless told not to, and the test's timers are fake.
  return doc.save({ useObjectStreams: false, objectsPerTick: Infinity })
}

/** {@link plainPdf} with one more stream, written as given. */
const withStream = (contents: Uint8Array, dict: Parameters<PDFContext['stream']>[1]) =>
  plainPdf((doc) => {
    doc.context.register(doc.context.stream(contents, dict))
  })

/** An object stream holding object 9999, its offsets header followed by `body`. */
const objectStreamText = (body: string) => `9999 0 ${body}`

/** `bytes` as a blob with `from` replaced by `to`, which must be the same length so the offsets still hold. */
const replacingText = (bytes: Uint8Array, from: string, to: string) => {
  const text = new TextDecoder('latin1').decode(bytes).replace(from, to)
  return new Blob([Uint8Array.from(text, (char) => char.charCodeAt(0))])
}

describe('compressPdf', () => {
  test('re-saves a PDF in a worker, keeping every page, when that makes it smaller', async () => {
    const original = new Blob([new Uint8Array(await plainPdf())])

    const compressed = await compressPdf(original)

    expect(compressed?.size).toBeLessThan(original.size)
    const reloaded = await PDFDocument.load(await compressed!.arrayBuffer(), { parseSpeed: Infinity })
    expect(reloaded.getPageCount()).toBe(300)
  })

  test.each(['/Byte#52ange', '/ByteRa#6ege'])(
    'keeps a digitally signed PDF whose byte range is written as %s, since re-saving would break the signature',
    async (escapedKey) => {
      const bytes = await plainPdf((doc) => {
        doc.context.register(doc.context.obj({ ByteRangeXX: [0, 10, 20, 30], Contents: PDFHexString.of('00') }))
      })

      expect(await compressPdf(replacingText(bytes, '/ByteRangeXX', escapedKey))).toBeNull()
    },
  )

  test('re-saves an unsigned PDF whose metadata only mentions a signature byte range, but keeps a signed one', async () => {
    const unsigned = new Blob([new Uint8Array(await plainPdf((doc) => doc.setKeywords(['/ByteRange', '/Sig'])))])
    const signed = new Blob([
      new Uint8Array(
        await plainPdf((doc) => {
          doc.setKeywords(['/ByteRange', '/Sig'])
          doc.context.register(doc.context.obj({ ByteRange: [0, 10, 20, 30], Contents: PDFHexString.of('00') }))
        }),
      ),
    ])

    expect((await compressPdf(unsigned))?.size).toBeLessThan(unsigned.size)
    expect(await compressPdf(signed)).toBeNull()
  })

  test('keeps the producer and modification date the PDF already had', async () => {
    const original = new Blob([
      new Uint8Array(
        await plainPdf((doc) => {
          doc.setProducer('Office scanner')
          doc.setModificationDate(new Date('2020-05-01T00:00:00Z'))
        }),
      ),
    ])

    const compressed = await compressPdf(original)

    const reloaded = await PDFDocument.load(await compressed!.arrayBuffer(), {
      parseSpeed: Infinity,
      updateMetadata: false,
    })
    expect(reloaded.getProducer()).toBe('Office scanner')
    expect(reloaded.getModificationDate()?.toISOString()).toBe('2020-05-01T00:00:00.000Z')
  })

  test('keeps a PDF declaring version 2.0 in its header only, which the re-save would lower to 1.7', async () => {
    expect(await compressPdf(replacingText(await plainPdf(), '%PDF-1.7', '%PDF-2.0'))).toBeNull()
  })

  test('re-saves a PDF declaring version 2.0 when its catalog declares it too, so the version holds', async () => {
    const bytes = await plainPdf((doc) => doc.catalog.set(PDFName.of('Version'), PDFName.of('2.0')))
    const original = replacingText(bytes, '%PDF-1.7', '%PDF-2.0')

    expect((await compressPdf(original))?.size).toBeLessThan(original.size)
  })

  test.each([
    ['a negative object count', '9999 0 << /Kept true >>', { N: -1, First: 7 }],
    ['fewer objects than its header lists', '9999 0 << /Kept true >>', { N: 0, First: 7 }],
    ['more objects than its header lists', '9999 0 << /Kept true >>', { N: 2, First: 7 }],
    ['an object offset past its end', '9999 90 << /Kept true >>', { N: 1, First: 8 }],
    ['a first object past its end', '9999 0 << /Kept true >>', { N: 1, First: 90 }],
  ])('fails on an object stream with %s, so the objects in it are not dropped', async (_, text, dict) => {
    const original = await withStream(new TextEncoder().encode(text), { Type: 'ObjStm', ...dict })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow(
      'This PDF stores its object data in a form that is not re-saved, so it was kept as is.',
    )
  })

  test('fails on an object stream whose data stops short, so the objects in it are not dropped', async () => {
    const deflated = zlibSync(new TextEncoder().encode(objectStreamText('<< /Kept true >>')))
    const original = await withStream(deflated.subarray(0, deflated.length - 6), {
      Type: 'ObjStm',
      N: 1,
      First: 7,
      Filter: 'FlateDecode',
    })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow()
  })

  test('fails on an object stream that does not parse, so the objects in it are not dropped', async () => {
    const original = await withStream(new TextEncoder().encode(objectStreamText('<< /Kept true')), {
      Type: 'ObjStm',
      N: 1,
      First: 7,
    })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow()
  })

  test('fails on an object stream with decode parameters, which pdf-lib would misread', async () => {
    const original = await withStream(zlibSync(new TextEncoder().encode(objectStreamText('<< /Kept true >>'))), {
      Type: 'ObjStm',
      N: 1,
      First: 7,
      Filter: 'FlateDecode',
      DecodeParms: { Predictor: 12, Columns: 4 },
    })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow(
      'This PDF stores its object data in a form that is not re-saved, so it was kept as is.',
    )
  })

  test.each([
    ['more entries than its data holds', { Size: 200_000, W: [1, 2, 1] }],
    ['more entries than can be re-saved', { Index: [0, 2 ** 20 + 1], W: [0, 0, 0] }],
  ])('fails on a cross-reference stream that lists %s', async (_, dict) => {
    const original = await withStream(new Uint8Array(), { Type: 'XRef', ...dict })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow(
      'This PDF lists more cross-reference entries than can be re-saved, so it was kept as is.',
    )
  })

  test('fails when its object streams inflate past the largest PDF it re-saves', async () => {
    const text = objectStreamText(`<< >>${' '.repeat(maxCompressiblePdfBytes)}`)
    const original = await withStream(zlibSync(new TextEncoder().encode(text)), {
      Type: 'ObjStm',
      N: 1,
      First: 7,
      Filter: 'FlateDecode',
    })

    await expect(compressPdf(new Blob([new Uint8Array(original)]))).rejects.toThrow(
      'This PDF holds more object data than can be re-saved, so it was kept as is.',
    )
  }, 60_000)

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
