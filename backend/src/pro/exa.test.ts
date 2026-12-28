/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { Elysia } from 'elysia'
import { createExaPlugin } from './exa'

describe('Pro - Exa Plugin', () => {
  let app: any
  let mockGetContents: any
  let consoleSpies: ConsoleSpies

  beforeAll(() => {
    consoleSpies = setupConsoleSpy()
  })

  afterAll(() => {
    consoleSpies.restore()
  })

  beforeEach(() => {
    mockGetContents = mock(() => Promise.resolve({ results: [] }))

    app = new Elysia().use(createExaPlugin(async () => ({ getContents: mockGetContents })))
  })

  describe('POST /fetch-content', () => {
    it('should fetch content successfully with API key configured', async () => {
      const mockContent = [
        {
          url: 'https://example.com',
          title: 'Test Page',
          text: 'This is the fetched content',
          author: 'Test Author',
        },
      ]
      mockGetContents.mockResolvedValueOnce({ results: mockContent })

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com' }),
        }),
      )

      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data).toEqual({
        data: {
          ...mockContent[0],
          isTruncated: false,
        },
        success: true,
      })
      expect(mockGetContents).toHaveBeenCalledWith(['https://example.com'], {
        livecrawlTimeout: 5_000,
        extras: { imageLinks: 1 },
        text: { maxCharacters: 16_000 },
      })
    })

    it('should handle fetch API errors gracefully', async () => {
      mockGetContents.mockRejectedValueOnce(new Error('Network error'))

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com' }),
        }),
      )

      expect(response.status).toBe(500)
      expect(await response.json()).toEqual({ success: false, data: null, error: 'Internal Server Error' })
    })

    it('should set isTruncated to true and append instruction when text reaches max characters limit', async () => {
      // Create text that is exactly at the limit (16,000 chars)
      const longText = 'A'.repeat(16_000)
      const mockContent = [
        {
          url: 'https://example.com/long',
          title: 'Long Page',
          text: longText,
        },
      ]
      mockGetContents.mockResolvedValueOnce({ results: mockContent })

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com/long' }),
        }),
      )

      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.data.isTruncated).toBe(true)
      expect(data.data.text).toContain('[Content truncated. Call fetch_content with max_length=32000 for more.]')
    })

    it('should enforce hard cap of 64000 characters', async () => {
      const mockContent = [
        {
          url: 'https://example.com',
          title: 'Test Page',
          text: 'Content',
        },
      ]
      mockGetContents.mockResolvedValueOnce({ results: mockContent })

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com', max_length: 100000 }),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockGetContents).toHaveBeenCalledWith(['https://example.com'], {
        livecrawlTimeout: 5_000,
        extras: { imageLinks: 1 },
        text: { maxCharacters: 64_000 },
      })
    })

    it('should enforce minimum of 1000 characters', async () => {
      const mockContent = [
        {
          url: 'https://example.com',
          title: 'Test Page',
          text: 'Content',
        },
      ]
      mockGetContents.mockResolvedValueOnce({ results: mockContent })

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com', max_length: 100 }),
        }),
      )

      expect(response.status).toBe(200)
      expect(mockGetContents).toHaveBeenCalledWith(['https://example.com'], {
        livecrawlTimeout: 5_000,
        extras: { imageLinks: 1 },
        text: { maxCharacters: 1_000 },
      })
    })

    it('should not append instruction when at hard cap', async () => {
      const longText = 'A'.repeat(64_000)
      const mockContent = [
        {
          url: 'https://example.com/long',
          title: 'Long Page',
          text: longText,
        },
      ]
      mockGetContents.mockResolvedValueOnce({ results: mockContent })

      const response = await app.handle(
        new Request('http://localhost/fetch-content', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://example.com/long', max_length: 64000 }),
        }),
      )

      expect(response.status).toBe(200)
      const data = await response.json()
      expect(data.data.isTruncated).toBe(true)
      expect(data.data.text).not.toContain('[Content truncated.')
    })
  })
})
