/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { PDFDocument } from 'pdf-lib'
import type { CompressPdfReply } from './compress-pdf'

self.onmessage = async ({ data }: MessageEvent<ArrayBuffer>) => {
  try {
    const doc = await PDFDocument.load(data)
    const bytes = await doc.save({ useObjectStreams: true })
    self.postMessage({ bytes } satisfies CompressPdfReply, { transfer: [bytes.buffer] })
  } catch (error) {
    self.postMessage({ error: String(error) } satisfies CompressPdfReply)
  }
}
