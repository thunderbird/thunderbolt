/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import type { NativePageRelay } from '@/browser/native-transport'

import { mobilePage } from './mobile-page'

/** The words the driver draws on the page; Rust bounds them again before they reach the site. */
const labelsSchema = z.record(z.string().max(32), z.string().max(64)).optional()
const snapshotParams = z.object({ labels: labelsSchema })
const pickerParams = z.object({ enabled: z.boolean(), requestId: z.string(), labels: labelsSchema })
const pickParams = z.object({ requestId: z.string() })

/** The mobile relay: `page/*` requests become pages-plugin commands. Mobile pages take no pointer or keyboard input. */
export const createMobileRelay =
  (label: string): NativePageRelay =>
  async (method, params) => {
    switch (method) {
      case 'page/snapshot':
        return mobilePage.snapshot(label, snapshotParams.parse(params).labels)
      case 'page/picker': {
        const { enabled, requestId, labels } = pickerParams.parse(params)
        return mobilePage.setPicker(label, enabled, requestId, labels)
      }
      case 'page/pick':
        return mobilePage.pollPicker(label, pickParams.parse(params).requestId)
      default:
        throw new Error(`Unsupported browser request ${method}`)
    }
  }
