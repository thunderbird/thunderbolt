/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { maxPageCanvasPixels, maxPreviewCanvasPixels, pagePixelRatio, pdfAssetsFolder } from './pdf-limits'

describe('pdfAssetsFolder', () => {
  const chunk = 'https://app.example/office/assets/pdf-thumbnail.js'

  test("names pdfjs's files at the root of an app served from the root", () => {
    expect(pdfAssetsFolder('/', chunk).href).toBe('https://app.example/pdfjs/')
  })

  test("names pdfjs's files under the path an app is served from", () => {
    expect(pdfAssetsFolder('/office/', chunk).href).toBe('https://app.example/office/pdfjs/')
  })
})

describe('pagePixelRatio', () => {
  test("draws a letter page 500 px wide at the screen's own ratio", () => {
    expect(pagePixelRatio(500, 647, 3, maxPageCanvasPixels)).toBe(3)
  })

  test('draws a thin, tall page at a lower ratio, so its canvas stays within the limit', () => {
    const ratio = pagePixelRatio(500, 500_000, 3, maxPageCanvasPixels)

    expect(ratio).toBeLessThan(1)
    expect(500 * ratio * 500_000 * ratio).toBeCloseTo(maxPageCanvasPixels, -1)
  })

  test("keeps 50 tall pages within the panel's shared budget, which a letter page at ratio 2 still fits", () => {
    const ratio = pagePixelRatio(500, 8390, 2, maxPreviewCanvasPixels / 50)

    expect(50 * 500 * ratio * 8390 * ratio).toBeCloseTo(maxPreviewCanvasPixels, -1)
    expect(pagePixelRatio(500, 647, 2, maxPreviewCanvasPixels / 50)).toBe(2)
  })

  test('never passes the page limit, whatever budget it is given', () => {
    const ratio = pagePixelRatio(500, 500_000, 3, maxPreviewCanvasPixels)

    expect(500 * ratio * 500_000 * ratio).toBeCloseTo(maxPageCanvasPixels, -1)
  })
})
