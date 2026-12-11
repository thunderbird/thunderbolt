/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { parseLoadError } from './gecko-load-errors'
import type { PreviewPageChange } from './preview-tabs'

/**
 * What `src-tauri/src/gecko.rs` emits; `id` is null for runtime-wide events such as `ready`.
 * The types are listed in spikes/gecko-embed-macos/host-tauri/glue/geckoview_glue.h.
 */
export type GeckoEvent = { id: number | null; type: string; value: string }

/**
 * What a session's event says about its page, or null for an event that isn't
 * about the page (a link to open in a new tab).
 */
export const toPageChange = ({ type, value }: GeckoEvent): PreviewPageChange | null => {
  switch (type) {
    case 'location':
      return { url: value }
    case 'title':
      return { title: value }
    case 'cangoback':
      return { canGoBack: value === 'true' }
    case 'cangoforward':
      return { canGoForward: value === 'true' }
    case 'pagestart':
      return { loading: true, progress: 0, loadError: undefined }
    case 'progress':
      return { progress: Number(value) }
    case 'pagestop':
      return { loading: false }
    case 'loaderror': {
      // The failed page has no title of its own; the tab falls back to its host.
      const { error, url } = parseLoadError(value)
      return { loadError: error, loading: false, title: undefined, ...(url && { url }) }
    }
    case 'crash':
      // The helper is gone; reloading opens the page in a new one.
      return { loadError: 'crashed', loading: false }
    case 'security':
      return { security: value === 'secure' ? 'secure' : 'insecure' }
    default:
      return null
  }
}
