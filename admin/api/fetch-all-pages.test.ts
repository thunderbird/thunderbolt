/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it, mock } from 'bun:test'
import { fetchAllPages } from './fetch-all-pages'

describe('fetchAllPages', () => {
  it('follows the cursor to the last page', async () => {
    const fetchPage = mock(async (cursor?: string) =>
      cursor === undefined ? { items: [1, 2], nextCursor: 'c2' } : { items: [3], nextCursor: null },
    )
    expect(await fetchAllPages(fetchPage)).toEqual([1, 2, 3])
    expect(fetchPage.mock.calls).toEqual([[undefined], ['c2']])
  })
})
