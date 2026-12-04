/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import { coverSize, previewThumbnail } from './thumbnail'

describe('coverSize', () => {
  it('keeps an image that already fits the thumbnail', () => {
    expect(coverSize(192, 400)).toBeNull()
    expect(coverSize(50, 50)).toBeNull()
  })

  it('scales the short side to the thumbnail edge and keeps the aspect ratio', () => {
    expect(coverSize(1200, 630)).toEqual({ width: 366, height: 192 })
    expect(coverSize(400, 800)).toEqual({ width: 192, height: 384 })
  })
})

describe('previewThumbnail', () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap
  afterEach(() => {
    globalThis.createImageBitmap = originalCreateImageBitmap
  })

  it('returns a small image unchanged, so a GIF keeps its animation', async () => {
    let closed = false
    globalThis.createImageBitmap = (async () => ({
      width: 64,
      height: 64,
      close: () => {
        closed = true
      },
    })) as unknown as typeof createImageBitmap
    const gif = new Blob(['gif'], { type: 'image/gif' })

    expect(await previewThumbnail(gif)).toBe(gif)
    expect(closed).toBe(true)
  })
})
