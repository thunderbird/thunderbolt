/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CompressPdfReply } from './compress-pdf'
import { resavePdf } from './resave-pdf'

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    // A PDF that comes back unchanged is no smaller, so compressPdf keeps the original without an error.
    const bytes = await resavePdf(new Uint8Array(data))
    self.postMessage({ bytes } satisfies CompressPdfReply, { transfer: [bytes.buffer] })
  } catch (error) {
    self.postMessage({ error: String(error) } satisfies CompressPdfReply)
  }
}
