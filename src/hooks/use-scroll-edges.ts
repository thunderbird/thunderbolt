/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useState } from 'react'

export type ScrollEdges = {
  /** Content is scrolled up past the top edge. */
  above: boolean
  /** Content continues past the bottom edge. */
  below: boolean
}

const noEdges: ScrollEdges = { above: false, below: false }

/** Where a scroller's content runs past its edges right now. */
export const readScrollEdges = ({ scrollTop, clientHeight, scrollHeight }: HTMLElement): ScrollEdges => ({
  above: scrollTop > 0,
  // A pixel of slack: fractional layout can leave scrollHeight a hair above the scrolled-to-end position.
  below: scrollTop + clientHeight < scrollHeight - 1,
})

/**
 * Tracks whether a scroller has content hidden above or below it, so its pinned header and footer can draw
 * an edge only while something passes underneath. Re-measures on scroll, on resize, and when the content
 * changes (a drill-in step swapping its form, a list filtering down). Attach the returned callback as the
 * scroller's `ref`.
 */
export const useScrollEdges = () => {
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  const [edges, setEdges] = useState<ScrollEdges>(noEdges)

  useEffect(() => {
    if (!scroller) {
      return
    }
    const update = () =>
      setEdges((previous) => {
        const next = readScrollEdges(scroller)
        return previous.above === next.above && previous.below === next.below ? previous : next
      })
    const resizeObserver = new ResizeObserver(update)
    const observeChildren = () => {
      resizeObserver.disconnect()
      resizeObserver.observe(scroller)
      for (const child of scroller.children) {
        resizeObserver.observe(child)
      }
    }
    const mutationObserver = new MutationObserver(() => {
      observeChildren()
      update()
    })
    observeChildren()
    mutationObserver.observe(scroller, { childList: true, subtree: true })
    scroller.addEventListener('scroll', update, { passive: true })
    update()
    return () => {
      resizeObserver.disconnect()
      mutationObserver.disconnect()
      scroller.removeEventListener('scroll', update)
    }
  }, [scroller])

  return [setScroller, edges] as const
}
