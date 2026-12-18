/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ModelPanel } from './page-state'

export const modelsPath = '/settings/models'

/**
 * The URL for a Models item page: `/settings/models/new`, `/settings/models/:id` or
 * `/settings/models/:id/edit`; the list itself when no page is open.
 */
export const modelPanelPath = (panel: ModelPanel): string => {
  if (!panel) {
    return modelsPath
  }
  if (panel.kind === 'add') {
    return `${modelsPath}/new`
  }
  const id = encodeURIComponent(panel.modelId)
  return panel.kind === 'edit' ? `${modelsPath}/${id}/edit` : `${modelsPath}/${id}`
}

/**
 * Reads the open item page from the part of the URL after `/settings/models/`. Anything it
 * doesn't recognise is the list, so a stale or mistyped link lands somewhere useful.
 */
export const parseModelPanel = (subpath: string): ModelPanel => {
  const [first, second, ...rest] = subpath.split('/').filter(Boolean)
  if (!first || rest.length > 0) {
    return null
  }
  const modelId = decodeURIComponent(first)
  if (second) {
    return second === 'edit' ? { kind: 'edit', modelId } : null
  }
  // Model ids are UUIDs, so a bare `new` is always the add page.
  return first === 'new' ? { kind: 'add' } : { kind: 'detail', modelId }
}
