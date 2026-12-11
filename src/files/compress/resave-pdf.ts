/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Unzlib } from 'fflate'
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  type PDFObject,
  PDFObjectStreamParser,
  type PDFRawStream,
  PDFStream,
  PDFXRefStreamParser,
} from 'pdf-lib'

/**
 * The most object data pdf-lib may inflate from one PDF. It matches `maxCompressiblePdfBytes`, the largest PDF the app
 * re-saves, so object streams cannot hand pdf-lib more to parse than a PDF that stores its objects uncompressed already
 * could. Not imported from there: that module would pull its lazy compressors into this worker.
 */
const maxInflatedObjectBytes = 32 * 1024 * 1024

/** The most cross-reference entries pdf-lib may read from one PDF. It builds an object for each one. */
const maxXrefEntries = 2 ** 20

/** Input fed to the inflater per step, which keeps what one step can produce small. */
const inflateStepBytes = 16 * 1024

const unsupportedForm = 'This PDF stores its object data in a form that is not re-saved, so it was kept as is.'

type Budget = { bytesLeft: number; entriesLeft: number; failure?: unknown }

const fail = (message: string): never => {
  throw new Error(message)
}

/**
 * pdf-lib decodes `#` escapes written in upper-case hex only, so a name that still holds a `#` may mean something
 * else to a PDF reader than it does to pdf-lib.
 */
const isUndecodedName = (name: PDFName) => name.decodeText().includes('#')

/**
 * Inflates a stream only to count its bytes, taking them from `budget`, and returns how many it holds. Fails as soon
 * as the budget runs out, and on data that does not inflate to its end. A stream with any other filter, or a chain of
 * filters, fails: counting it would mean running pdf-lib's own decoder, which inflates a whole Flate block at once.
 */
const spend = (stream: PDFRawStream, budget: Budget): number => {
  const bytesBefore = budget.bytesLeft
  const take = (bytes: number) => {
    budget.bytesLeft -= bytes
    if (budget.bytesLeft < 0) {
      fail('This PDF holds more object data than can be re-saved, so it was kept as is.')
    }
  }
  if (stream.dict.keys().some(isUndecodedName)) {
    return fail(unsupportedForm)
  }
  const filter = stream.dict.lookup(PDFName.of('Filter'))
  const filters = filter instanceof PDFArray ? filter.asArray() : filter ? [filter] : []
  if (filters.length === 0) {
    take(stream.contents.length)
    return stream.contents.length
  }
  if (filters.length > 1 || filters[0] !== PDFName.of('FlateDecode')) {
    return fail(unsupportedForm)
  }
  const { contents } = stream
  const inflater = new Unzlib((chunk) => take(chunk.length))
  for (let offset = 0; offset === 0 || offset < contents.length; offset += inflateStepBytes) {
    inflater.push(contents.subarray(offset, offset + inflateStepBytes), offset + inflateStepBytes >= contents.length)
  }
  return bytesBefore - budget.bytesLeft
}

/** The value of `number` when it is a safe integer of zero or more. Otherwise fails, so the original file is kept. */
const wholeNumber = (number: PDFNumber) => {
  const value = number.asNumber()
  return Number.isSafeInteger(value) && value >= 0 ? value : fail(unsupportedForm)
}

/** The values of `array`, each read with {@link wholeNumber}. Fails on an entry that is not a number. */
const wholeNumbers = (array: PDFArray) => array.asArray().map((_, index) => wholeNumber(array.lookup(index, PDFNumber)))

/** The total of `values`. */
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

/**
 * pdf-lib builds the entries a cross-reference stream declares in its dictionary, however few bytes the stream holds.
 * Fails unless those entries fit in the `inflatedBytes` the stream holds and in what is left of the entry budget.
 */
const checkXrefEntries = (stream: PDFRawStream, inflatedBytes: number, budget: Budget) => {
  const index = stream.dict.lookup(PDFName.of('Index'))
  const entries =
    index instanceof PDFArray
      ? sum(wholeNumbers(index).filter((_, position) => position % 2 === 1))
      : wholeNumber(stream.dict.lookup(PDFName.of('Size'), PDFNumber))
  const entryBytes = sum(wholeNumbers(stream.dict.lookup(PDFName.of('W'), PDFArray)).slice(0, 3))
  budget.entriesLeft -= entries
  if (entries * entryBytes > inflatedBytes || budget.entriesLeft < 0) {
    fail('This PDF lists more cross-reference entries than can be re-saved, so it was kept as is.')
  }
}

/**
 * pdf-lib trusts an object stream's `/N` and `/First`: a count of zero or less parses nothing and drops the stream's
 * objects without an error. Fails unless the header before `/First` lists exactly `/N` object numbers and offsets, each
 * offset pointing inside the stream.
 */
const checkObjectStreamHeader = (stream: PDFRawStream) => {
  const count = wholeNumber(stream.dict.lookup(PDFName.of('N'), PDFNumber))
  const first = wholeNumber(stream.dict.lookup(PDFName.of('First'), PDFNumber))
  const data = decodePDFRawStream(stream).decode()
  const header = new TextDecoder('latin1').decode(data.subarray(0, first)).split(/\s+/).filter(Boolean)
  const offsets = header.filter((_, position) => position % 2 === 1).map(Number)
  if (
    first > data.length ||
    header.length !== count * 2 ||
    !header.every((token) => /^\d+$/.test(token)) ||
    offsets.some((offset) => first + offset >= data.length)
  ) {
    fail(unsupportedForm)
  }
}

/** Runs `step`, keeping its first error in `budget`: pdf-lib replaces it with a generic one about an invalid object. */
const keepingFailure = <T>(budget: Budget, step: () => T): T => {
  try {
    return step()
  } catch (error) {
    budget.failure ??= error
    throw error
  }
}

/** The version pdf-lib writes in the header of every PDF it saves. */
const savedHeaderVersion = 1.7

/**
 * Whether re-saving would lower the PDF version `doc` declares. pdf-lib always writes a 1.7 header and keeps the
 * catalog's `/Version`, which a reader takes over the header when it is later.
 */
const lowersVersion = (doc: PDFDocument) => {
  const header = Number(/^%PDF-(\d+\.\d+)/.exec(doc.context.header.toString())?.[1])
  const catalog = doc.catalog.lookup(PDFName.of('Version'))
  const catalogVersion = catalog instanceof PDFName ? Number(catalog.decodeText()) || 0 : 0
  return header > Math.max(savedHeaderVersion, catalogVersion)
}

const signatureTypes = new Set([PDFName.of('Sig'), PDFName.of('DocTimeStamp')])

/**
 * Whether `object`, or anything written inside it, marks a digital signature: a signature or timestamp dictionary, its
 * byte range, document permissions, or a form's signature flags. A name pdf-lib may have read differently counts too,
 * since then the answer is unknown.
 */
const marksSignature = (object: PDFObject): boolean => {
  if (object instanceof PDFName) {
    return isUndecodedName(object)
  }
  if (object instanceof PDFStream) {
    return marksSignature(object.dict)
  }
  if (object instanceof PDFArray) {
    return object.asArray().some(marksSignature)
  }
  if (!(object instanceof PDFDict)) {
    return false
  }
  const type = object.get(PDFName.of('Type'))
  const sigFlags = object.get(PDFName.of('SigFlags'))
  return (
    object.has(PDFName.of('ByteRange')) ||
    object.has(PDFName.of('Perms')) ||
    (type instanceof PDFName && signatureTypes.has(type)) ||
    (sigFlags !== undefined && !(sigFlags instanceof PDFNumber && sigFlags.asNumber() === 0)) ||
    object.entries().some(([key, value]) => marksSignature(key) || marksSignature(value))
  )
}

/**
 * Re-saves a PDF through pdf-lib with object streams, keeping its document information as it was. A digitally signed
 * PDF comes back unchanged, because re-saving rewrites the bytes its signature covers, and so does one whose declared
 * version the re-save would lower. Loading fails on any object pdf-lib cannot parse, because the save would
 * leave it out. It also fails once the object and cross-reference streams pdf-lib has to inflate hold more than it can
 * re-save.
 */
export const resavePdf = async (data: Uint8Array): Promise<Uint8Array> => {
  const budget: Budget = { bytesLeft: maxInflatedObjectBytes, entriesLeft: maxXrefEntries }
  const { forStream: objectStreamParser } = PDFObjectStreamParser
  const { forStream: xrefStreamParser } = PDFXRefStreamParser
  // pdf-lib has no size option, and these two factories are the only places it inflates while loading.
  PDFObjectStreamParser.forStream = (stream, shouldWaitForTick) =>
    keepingFailure(budget, () => {
      // pdf-lib ignores decode parameters, so it would misread an object stream that has them.
      if (stream.dict.has(PDFName.of('DecodeParms'))) {
        fail(unsupportedForm)
      }
      spend(stream, budget)
      checkObjectStreamHeader(stream)
      return objectStreamParser(stream, shouldWaitForTick)
    })
  // pdf-lib reads a cross-reference stream only for its trailer, so its decode parameters do not matter.
  PDFXRefStreamParser.forStream = (stream) =>
    keepingFailure(budget, () => {
      checkXrefEntries(stream, spend(stream, budget), budget)
      return xrefStreamParser(stream)
    })
  try {
    // The worker has nothing else to do, so pdf-lib need not pause between objects.
    const doc = await PDFDocument.load(data, {
      parseSpeed: Infinity,
      throwOnInvalidObject: true,
      updateMetadata: false,
    })
    if (lowersVersion(doc) || doc.context.enumerateIndirectObjects().some(([, object]) => marksSignature(object))) {
      return data
    }
    return await doc.save({ useObjectStreams: true, objectsPerTick: Infinity })
  } catch (error) {
    throw budget.failure ?? error
  } finally {
    PDFObjectStreamParser.forStream = objectStreamParser
    PDFXRefStreamParser.forStream = xrefStreamParser
  }
}
