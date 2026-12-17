/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState } from 'react'

const previewCount = 5
export const recentChatsPreviewCount = 20

/** Local lists reveal existing rows. Cloud Recents also uses this limit to request rows. */
export const useSidebarPreviewLimit = (initialCount: number) => {
  const [visibleCount, setVisibleCount] = useState(initialCount)
  return {
    visibleCount,
    toggle: (total: number) =>
      setVisibleCount((previous) => (previous >= total ? initialCount : previous + previewCount)),
  }
}

export type SidebarPreviewLimit = ReturnType<typeof useSidebarPreviewLimit> & { total: number; loading: boolean }

/** Keep sidebar sections compact without hiding their current project or chat. */
export const useSidebarPreviewState = <T extends { id: string }>(
  items: T[],
  activeId?: string | null,
  initialCount = previewCount,
  remote?: SidebarPreviewLimit,
) => {
  const local = useSidebarPreviewLimit(initialCount)
  const { visibleCount, toggle } = remote ?? local
  const total = remote?.total ?? items.length
  const hasOverflow = total > initialCount
  const showAll = visibleCount >= total
  const activeIndex = items.findIndex((item) => item.id === activeId)
  const preview =
    activeIndex >= visibleCount
      ? [...items.slice(0, visibleCount - 1), items[activeIndex]]
      : items.slice(0, visibleCount)

  return {
    items: preview,
    hasOverflow,
    showAll,
    toggle: () => toggle(total),
  }
}
