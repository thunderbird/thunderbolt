/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { readScrollEdges } from './use-scroll-edges'

const scroller = (scrollTop: number, clientHeight: number, scrollHeight: number) =>
  ({ scrollTop, clientHeight, scrollHeight }) as HTMLElement

describe('readScrollEdges', () => {
  it('reports no edges when the content fits', () => {
    expect(readScrollEdges(scroller(0, 600, 600))).toEqual({ above: false, below: false })
  })

  it('reports content below at the top of a long page', () => {
    expect(readScrollEdges(scroller(0, 600, 1200))).toEqual({ above: false, below: true })
  })

  it('reports both edges mid-scroll', () => {
    expect(readScrollEdges(scroller(300, 600, 1200))).toEqual({ above: true, below: true })
  })

  it('treats a sub-pixel remainder at the end as the end', () => {
    expect(readScrollEdges(scroller(599.5, 600, 1200))).toEqual({ above: true, below: false })
  })
})
