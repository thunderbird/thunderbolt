/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { z } from 'zod'
import type { PageAction } from '@shared/page-protocol'

import { invokeBrowserAction } from './native-action'
import type { NativePageRelay } from './native-transport'

const snapshotParams = z.object({ screenshot: z.boolean().optional() })
const pickerParams = z.object({ enabled: z.boolean(), requestId: z.string() })
const pickParams = z.object({ requestId: z.string() })
// Rust owns action validation (`deny_unknown_fields`, bounds), so only the envelope is checked here.
const actionParams = z.custom<PageAction>((value) => typeof value === 'object' && value !== null)

/**
 * The desktop relay: `page/*` requests become the Tauri commands that evaluate `page-driver.js` in the page.
 *
 * `page/action` goes through `invokeBrowserAction`, which holds the native input ticket, so aborting the
 * request signal (Stop, or the document being replaced) revokes queued input.
 */
export const createDesktopRelay =
  (label: string, native: typeof invoke = invoke): NativePageRelay =>
  async (method, params, signal) => {
    switch (method) {
      case 'page/snapshot':
        return native('browser_agent_snapshot', { label, screenshot: snapshotParams.parse(params).screenshot ?? false })
      case 'page/action':
        await invokeBrowserAction(label, actionParams.parse(params), signal, native)
        return true
      case 'page/picker': {
        const { enabled, requestId } = pickerParams.parse(params)
        return native('browser_set_picker', { label, enabled, requestId })
      }
      case 'page/pick':
        return native('browser_poll_picker', { label, requestId: pickParams.parse(params).requestId })
      default:
        throw new Error(`Unsupported browser request ${method}`)
    }
  }
