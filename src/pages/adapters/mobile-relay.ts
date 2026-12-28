/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import type { NativePageRelay } from '@/browser/native-transport'

import { mobilePage } from './mobile-page'

const pickerParams = z.object({ enabled: z.boolean(), requestId: z.string() })
const pickParams = z.object({ requestId: z.string() })

/** The mobile relay: `page/*` requests become pages-plugin commands. Mobile pages take no pointer or keyboard input. */
export const createMobileRelay =
  (label: string): NativePageRelay =>
  async (method, params) => {
    switch (method) {
      case 'page/snapshot':
        return mobilePage.snapshot(label)
      case 'page/picker': {
        const { enabled, requestId } = pickerParams.parse(params)
        return mobilePage.setPicker(label, enabled, requestId)
      }
      case 'page/pick':
        return mobilePage.pollPicker(label, pickParams.parse(params).requestId)
      default:
        throw new Error(`Unsupported browser request ${method}`)
    }
  }
