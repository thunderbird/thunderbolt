/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import type { PageAction } from '@shared/page-protocol'
import type { NativePageRelay } from '@/browser/native-transport'

import { mobilePage } from './mobile-page'

const pickerParams = z.object({ enabled: z.boolean(), requestId: z.string() })
const pickParams = z.object({ requestId: z.string() })
// Rust owns action validation (`deny_unknown_fields`, bounds), so only the envelope is checked here.
const actionParams = z.custom<PageAction>((value) => typeof value === 'object' && value !== null)

/** The mobile relay: `page/*` requests become pages-plugin commands. `page/action` is synthetic DOM input. */
export const createMobileRelay =
  (label: string): NativePageRelay =>
  async (method, params, signal) => {
    switch (method) {
      case 'page/snapshot':
        return mobilePage.snapshot(label)
      case 'page/action': {
        // The native queue can hold this action behind a stalled operation; Stop must keep it from running later.
        const cancel = () => void mobilePage.cancelActs(label).catch(() => {})
        signal?.addEventListener('abort', cancel, { once: true })
        try {
          await mobilePage.act(label, actionParams.parse(params))
        } finally {
          signal?.removeEventListener('abort', cancel)
        }
        return true
      }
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
