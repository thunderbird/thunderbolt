/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setupConsoleSpy } from '@/test-utils/console-spies'
import { expect, mock, test } from 'bun:test'
import { Elysia } from 'elysia'
import type { ContentsOptions, Exa, SearchResponse } from 'exa-js'
import { createExaPlugin } from './exa'
import type { FetchContentResponse } from './types'

const source = { id: 'page', url: 'https://source.test', title: 'Test Page' }

/** Exercise the production route with an injected SDK response. */
const fetchPage = async (
  getContents: () => Promise<SearchResponse<ContentsOptions>>,
  maxLength?: number,
  status = 200,
): Promise<FetchContentResponse> => {
  const app = new Elysia().use(createExaPlugin(async () => ({ getContents: getContents as Exa['getContents'] })))
  const response = await app.handle(
    new Request('http://localhost/fetch-content', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: source.url, max_length: maxLength }),
    }),
  )
  expect(response.status).toBe(status)
  return response.json()
}

test('fetches the requested URL with the default Exa options and preserves the page metadata', async () => {
  const page = { ...source, author: 'Test Author', text: 'Page content' }
  const getContents = mock(async () => ({ requestId: 'test', results: [page] }))

  expect(await fetchPage(getContents)).toEqual({ success: true, data: { ...page, isTruncated: false } })
  expect(getContents).toHaveBeenCalledWith([page.url], {
    livecrawlTimeout: 5_000,
    extras: { imageLinks: 1 },
    text: { maxCharacters: 16_000 },
  })
})

test('keeps the provider error out of the response', async () => {
  const spies = setupConsoleSpy()
  try {
    const response = await fetchPage(
      async () => {
        throw new Error('Network error')
      },
      undefined,
      500,
    )
    expect(response).toEqual({ success: false, data: null, error: 'Internal Server Error' })
  } finally {
    spies.restore()
  }
})

test.each([
  [100, 1_000],
  [32_000, 32_000],
  [100_000, 64_000],
])('passes max_length=%i to Exa as maxCharacters=%i', async (maxLength, maxCharacters) => {
  const getContents = mock(async () => ({ requestId: 'test', results: [{ ...source, text: 'Page content' }] }))
  await fetchPage(getContents, maxLength)
  expect(getContents).toHaveBeenCalledWith([source.url], expect.objectContaining({ text: { maxCharacters } }))
})

test('suggests doubling the default limit when Exa returns exactly that many characters', async () => {
  const text = 'A'.repeat(16_000)
  const { data } = await fetchPage(async () => ({ requestId: 'test', results: [{ ...source, text }] }))
  expect(data?.isTruncated).toBe(true)
  expect(data?.text).toContain('[Content truncated. Call fetch_content with max_length=32000 for more.]')
})

test('omits the retry hint at the maximum length', async () => {
  const text = 'A'.repeat(64_000)
  const { data } = await fetchPage(async () => ({ requestId: 'test', results: [{ ...source, text }] }), 64_000)
  expect(data?.isTruncated).toBe(true)
  expect(data?.text).toBe(text)
})

test.each([
  { text: 'page body', date: '2026-09-01', truncated: false },
  { text: 'x'.repeat(1000), date: '2026-09-02', truncated: true },
])(
  'preserves the publication date and reports truncation (truncated=$truncated)',
  async ({ text, date, truncated }) => {
    const getContents = mock(async () => ({
      results: [{ ...source, text, publishedDate: date }],
      statuses: [{ id: 'page', status: 'success', source: 'cached' }],
      requestId: 'test',
    }))
    const body = await fetchPage(getContents, 1000)
    expect(body.data?.publishedDate).toBe(date)
    expect(body.data).not.toHaveProperty('published_date')
    expect(body.data?.text.startsWith(text)).toBe(true)
    expect(body.data?.isTruncated).toBe(truncated)
    expect(getContents).toHaveBeenCalledTimes(1)
  },
)

test.each([
  { name: 'failure status despite body text', status: 'error', text: 'Page Not Found' },
  { name: 'unknown status', status: 'pending', text: 'page body' },
  { name: 'empty result', status: 'success', text: null },
  { name: 'missing text', status: 'success', text: undefined },
  { name: 'empty text', status: 'success', text: '' },
  { name: 'whitespace text', status: 'success', text: ' \n\t ' },
])('rejects $name', async ({ status, text }) => {
  const getContents = mock(async () => ({
    results: text === null ? [] : [{ ...source, text }],
    statuses: [{ id: 'page', status, source: 'live' }],
    requestId: 'test',
  }))
  expect(await fetchPage(getContents)).toEqual({
    data: null,
    success: false,
    error: expect.stringContaining('Source did not load'),
  })
  expect(getContents).toHaveBeenCalledTimes(1)
})

test.each(['success', 'error'])('matches mixed-batch statuses by result ID (%s)', async (status) => {
  const text = 'HTTP 404 Not Found means the requested resource could not be found.'
  const getContents = mock(async () => ({
    results: [
      { ...source, text },
      { id: 'other', url: 'https://other.test', title: null, text: 'Other content' },
    ],
    statuses: [
      { id: 'other', status: status === 'success' ? 'error' : 'success', source: 'live' },
      { id: 'page', status, source: 'cached' },
    ],
    requestId: 'test',
  }))
  const body = await fetchPage(getContents)
  expect(body.success).toBe(status === 'success')
  expect(body.data?.text ?? null).toBe(status === 'success' ? text : null)
})

const casesWithoutMatchingStatus = [
  { name: 'omitted statuses', statuses: undefined },
  { name: 'empty statuses', statuses: [] },
  { name: 'unmatched status ID', statuses: [{ id: 'other', status: 'error', source: 'live' }] },
]

test.each(casesWithoutMatchingStatus)('falls back to text for $name', async ({ statuses }) => {
  for (const text of ['page body', '', ' \n\t ']) {
    const body = await fetchPage(async () => ({
      results: [{ ...source, text }],
      statuses,
      requestId: 'test',
    }))
    expect(body.success).toBe(Boolean(text.trim()))
    expect(body.data?.text ?? null).toBe(text.trim() ? text : null)
    if (!text.trim()) {
      expect(body.error).toContain('Source did not load')
    }
  }
})
