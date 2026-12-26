/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { z } from 'zod'
import { McpToolError } from './access'
import {
  chunkText,
  decodeCursor,
  encodeCursor,
  limitSchema,
  pageByBudget,
  pageById,
  toPage,
  truncateText,
} from './pagination'

describe('pageByBudget', () => {
  it('keeps everything under budget', () => {
    expect(pageByBudget(['a', 'b'], 100)).toEqual({ items: ['a', 'b'], truncated: false })
  })

  it('cuts at the budget and flags it', () => {
    const items = Array.from({ length: 10 }, () => 'x'.repeat(98))
    const page = pageByBudget(items, 350)
    expect(page.items).toHaveLength(3)
    expect(page.truncated).toBe(true)
  })

  it('cuts the default budget at 50k characters', () => {
    const items = Array.from({ length: 100 }, () => 'x'.repeat(998))
    const page = pageByBudget(items)
    expect(page.items).toHaveLength(50)
    expect(page.truncated).toBe(true)
  })

  it('always keeps the first item', () => {
    expect(pageByBudget(['x'.repeat(500), 'y'], 10)).toEqual({ items: ['x'.repeat(500)], truncated: true })
  })

  it('handles an empty list', () => {
    expect(pageByBudget([])).toEqual({ items: [], truncated: false })
  })
})

describe('cursors without Node Buffer', () => {
  it('round-trips when Buffer does not exist, as in the webview', () => {
    const original = globalThis.Buffer
    // @ts-expect-error The webview has no Buffer.
    delete globalThis.Buffer
    try {
      const cursor = encodeCursor({ afterId: 'é😀' })
      expect(decodeCursor(cursor, z.object({ afterId: z.string() }))).toEqual({ afterId: 'é😀' })
      expect(() => decodeCursor('not*base64', z.object({ afterId: z.string() }))).toThrow(McpToolError)
    } finally {
      globalThis.Buffer = original
    }
  })
})

describe('cursors', () => {
  const schema = z.object({ n: z.number() })

  it('round-trips', () => {
    expect(decodeCursor(encodeCursor({ n: 3 }), schema)).toEqual({ n: 3 })
  })

  it('rejects junk and wrong shapes', () => {
    expect(() => decodeCursor('%%%', schema)).toThrow(McpToolError)
    expect(() => decodeCursor(encodeCursor({ n: 'x' }), schema)).toThrow('Invalid cursor')
  })
})

describe('pageById', () => {
  const rows = ['c', 'a', 'b', 'd'].map((id) => ({ id }))

  it('orders by id and resumes after the cursor', () => {
    const first = pageById(rows, { limit: 2 })
    expect(first.rows.map((row) => row.id)).toEqual(['a', 'b'])
    expect(first.hasMore).toBe(true)
    const next = pageById(rows, { limit: 2, cursor: encodeCursor({ afterId: 'b' }) })
    expect(next.rows.map((row) => row.id)).toEqual(['c', 'd'])
    expect(next.hasMore).toBe(false)
  })
})

describe('toPage', () => {
  it('issues a cursor for the last kept row only when more exists', () => {
    const rows = [{ id: 'a' }, { id: 'b' }]
    expect(
      toPage(
        rows,
        false,
        (row) => row.id,
        () => ({}),
      ).nextCursor,
    ).toBeUndefined()
    const page = toPage(
      rows,
      true,
      (row) => row.id,
      (last) => ({ afterId: last.id }),
    )
    expect(decodeCursor(page.nextCursor as string, z.object({ afterId: z.string() }))).toEqual({ afterId: 'b' })
  })

  it('points the cursor at the last row that fit when the budget cut the page', () => {
    const rows = Array.from({ length: 100 }, (_, index) => ({ id: String(index), pad: 'x'.repeat(2_000) }))
    const page = toPage(
      rows,
      false,
      (row) => row,
      (last) => ({ afterId: last.id }),
    )
    expect(page.items.length).toBeLessThan(100)
    const { afterId } = decodeCursor(page.nextCursor as string, z.object({ afterId: z.string() }))
    expect(afterId).toBe(page.items[page.items.length - 1].id)
  })
})

describe('chunkText', () => {
  it('walks the full text through nextOffset', () => {
    const text = 'abcdefghij'
    let offset: number | undefined = 0
    let out = ''
    while (offset !== undefined) {
      const chunk: ReturnType<typeof chunkText> = chunkText(text, offset, 4)
      out += chunk.text
      offset = chunk.nextOffset
      expect(chunk.totalLength).toBe(10)
    }
    expect(out).toBe(text)
  })

  it('does not split a surrogate pair', () => {
    expect(chunkText('ab😀cd', 0, 3).text).toBe('ab')
    expect(truncateText('ab😀cd', 3)).toEqual({ text: 'ab', truncated: true })
  })

  it('has no nextOffset for a short text', () => {
    expect(chunkText('hi')).toEqual({ text: 'hi', offset: 0, totalLength: 2 })
  })
})

describe('limitSchema', () => {
  it('defaults to 50 and caps at 200', () => {
    expect(limitSchema.parse(undefined)).toBe(50)
    expect(limitSchema.safeParse(200).success).toBe(true)
    expect(limitSchema.safeParse(201).success).toBe(false)
    expect(limitSchema.safeParse(0).success).toBe(false)
  })
})
