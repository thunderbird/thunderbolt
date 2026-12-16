/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { loadDevicePreviewImage } from './device-image'

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('loadDevicePreviewImage', () => {
  it('follows a public redirect and accepts a JPEG labeled image/jpg', async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
    const seen: string[] = []
    const blob = await loadDevicePreviewImage('https://example.com/photo', async (url) => {
      seen.push(url)
      if (url.endsWith('/photo')) {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/photo.jpg' } })
      }
      return new Response(jpeg, { headers: { 'content-type': 'image/jpg' } })
    })

    expect(seen).toEqual(['https://example.com/photo', 'https://cdn.example.com/photo.jpg'])
    expect(blob.type).toBe('image/jpeg')
  })

  it('refuses an HTML body and a private redirect', async () => {
    await expect(
      loadDevicePreviewImage('https://example.com/photo', async () => new Response('<html>', { status: 200 })),
    ).rejects.toThrow('Preview image unavailable')

    await expect(
      loadDevicePreviewImage(
        'https://example.com/photo',
        async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret.png' } }),
      ),
    ).rejects.toThrow('Preview image unavailable')
  })

  it('sniffs a PNG when the server omits a type', async () => {
    const blob = await loadDevicePreviewImage(
      'https://example.com/photo',
      async () => new Response(png, { headers: { 'content-type': 'application/octet-stream' } }),
    )
    expect(blob.type).toBe('image/png')
  })

  it('labels the blob by its signature when the header names another image type', async () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])
    const blob = await loadDevicePreviewImage(
      'https://example.com/photo.png',
      async () => new Response(jpeg, { headers: { 'content-type': 'image/png' } }),
    )
    expect(blob.type).toBe('image/jpeg')
  })

  it('refuses an HTML body labelled as a PNG', async () => {
    await expect(
      loadDevicePreviewImage(
        'https://example.com/photo',
        async () => new Response('<html>', { headers: { 'content-type': 'image/png' } }),
      ),
    ).rejects.toThrow('Preview image unavailable')
  })

  it('stops waiting when the image host does not answer', async () => {
    await expect(
      loadDevicePreviewImage(
        'https://example.com/photo',
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(init.signal?.reason ?? new Error('aborted'))
            })
          }),
        AbortSignal.timeout(30),
      ),
    ).rejects.toThrow()
  })

  it('stops reading an image body that never finishes', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise(() => {})
      },
    })
    await expect(
      loadDevicePreviewImage(
        'https://example.com/photo',
        async () => new Response(stream, { headers: { 'content-type': 'image/png' } }),
        AbortSignal.timeout(30),
      ),
    ).rejects.toThrow()
  })

  it('stops reading once the body passes the size limit', async () => {
    let reads = 0
    const chunk = new Uint8Array(1024 * 1024)
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1
        controller.enqueue(chunk)
      },
    })
    await expect(loadDevicePreviewImage('https://example.com/photo', async () => new Response(stream))).rejects.toThrow(
      'Preview image unavailable',
    )
    // One extra pull can sit in the stream queue; the reader still stops at the limit.
    expect(reads).toBeLessThanOrEqual(4)
  })
})
