/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { publicWebMediaUrl } from '@/integrations/standalone-search/url-policy'
import { nativeFetch } from '@/lib/native-fetch'

const maxImageBytes = 2 * 1024 * 1024
const maxRedirects = 5
const namedImageTypes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'])

type PreviewFetch = (url: string, init?: RequestInit) => Promise<Response>

/**
 * The bytes are a preview image, or null when the header and the file signature disagree.
 * `image/jpg` is the misspelled JPEG type some publishers send.
 */
const imageType = (header: string | null, bytes: Uint8Array): string | null => {
  const declared = header?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (declared === 'image/jpg') {
    return 'image/jpeg'
  }
  if (namedImageTypes.has(declared)) {
    return declared
  }
  if (declared && declared !== 'application/octet-stream' && declared !== 'binary/octet-stream') {
    return null
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

/**
 * Load a preview image from the device.
 * Desktop and mobile cannot put a publisher URL in an image tag, and a browser fetch cannot read
 * those bytes across origins. The native HTTP client can. The address stays on the device.
 *
 * @param url - A public image URL already chosen for the card.
 * @param fetchImpl - Native fetch, replaceable in tests.
 */
export const loadDevicePreviewImage = async (url: string, fetchImpl: PreviewFetch = nativeFetch): Promise<Blob> => {
  let current = url
  for (let hop = 0; hop < maxRedirects; hop++) {
    const response = await fetchImpl(current, {
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif' },
    })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      const next = location && URL.canParse(location, current) ? new URL(location, current).href : null
      const safe = publicWebMediaUrl(next)
      if (!safe || safe === current) {
        throw new Error('Preview image unavailable')
      }
      current = safe
      continue
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Preview image unavailable')
    }
    if (Number(response.headers.get('content-length')) > maxImageBytes) {
      await response.body?.cancel()
      throw new Error('Preview image unavailable')
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength === 0 || bytes.byteLength > maxImageBytes) {
      throw new Error('Preview image unavailable')
    }
    const type = imageType(response.headers.get('content-type'), bytes)
    if (!type) {
      throw new Error('Preview image unavailable')
    }
    return new Blob([bytes], { type })
  }
  throw new Error('Preview image unavailable')
}
