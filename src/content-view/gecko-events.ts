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
 * about the page (a link to open in a new tab, a crash).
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
    case 'security':
      return { security: value === 'secure' ? 'secure' : 'insecure' }
    default:
      return null
  }
}

/**
 * Whether a tab's `url` is one its page reported, rather than an address to load.
 * `reported` holds the page's locations not yet rendered, oldest first: a render
 * can show an older one after a newer one has arrived. Returns the reports still
 * after `url` when it is one of them, or null when `url` is new.
 */
export const takeReportedUrl = (reported: readonly string[], url: string): string[] | null => {
  const index = reported.indexOf(url)
  return index === -1 ? null : reported.slice(index + 1)
}
