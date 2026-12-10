/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, mock } from 'bun:test'

/** Matches the URLs every pdfjs document the app opens is given for pdfjs's support files: absolute, on the app's server. */
export const pdfAssetOptions = {
  standardFontDataUrl: expect.stringMatching(/^[a-z]+:\/\/.*\/pdfjs\/standard_fonts\/$/),
  cMapUrl: expect.stringMatching(/^[a-z]+:\/\/.*\/pdfjs\/cmaps\/$/),
  cMapPacked: true,
  wasmUrl: expect.stringMatching(/^[a-z]+:\/\/.*\/pdfjs\/wasm\/$/),
  iccUrl: expect.stringMatching(/^[a-z]+:\/\/.*\/pdfjs\/iccs\/$/),
}

/** A font as the test document holds it. pdfjs names each font after its document. */
type FakeFontFace = { family: string }

/**
 * Gives the test DOM the `document.fonts` it lacks, holding a font for each of `families`. `add` loads one more, as
 * pdfjs does while it draws, and `remove` unloads it, as pdfjs's clean-up does.
 */
export const fakeDocumentFonts = (...families: string[]) => {
  const fonts = new Set<FakeFontFace>(families.map((family) => ({ family })))
  Object.defineProperty(document, 'fonts', { configurable: true, value: fonts })
  return {
    add: (family: string) => {
      const font = { family }
      fonts.add(font)
      return () => fonts.delete(font)
    },
    families: () => [...fonts].map((font) => font.family),
    restore: () => Reflect.deleteProperty(document, 'fonts'),
  }
}

/**
 * A stand-in for `Worker`, in place from `install` to `restore`. `started` lists the workers started since `install`,
 * each recording whether it was stopped.
 */
export const fakeWorkers = () => {
  const realWorker = globalThis.Worker
  class FakeWorker extends EventTarget {
    terminate = mock(() => {})
    postMessage = mock(() => {})
    constructor(readonly url: string | URL) {
      super()
      started.push(this)
    }
  }
  const started: FakeWorker[] = []
  const setWorker = (value: typeof realWorker | typeof FakeWorker) =>
    Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value })
  return {
    started,
    install: () => {
      started.length = 0
      setWorker(FakeWorker)
    },
    restore: () => setWorker(realWorker),
  }
}
