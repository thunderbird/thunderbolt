/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ThunderboltUIMessage } from '@/types'
import { describe, expect, it } from 'vitest'
import { estimateTokensForMessages, estimateTokensForText } from './tokenizers'

describe('tokenizers', () => {
  describe('estimateTokensForText', () => {
    it('should return 0 for empty text', () => {
      expect(estimateTokensForText('')).toBe(0)
    })

    it('should estimate reasonable token counts', () => {
      const shortText = 'Hi'
      const longText = 'This is a much longer piece of text that should result in more tokens than the short text.'

      const shortTokens = estimateTokensForText(shortText)
      const longTokens = estimateTokensForText(longText)

      expect(longTokens).toBeGreaterThan(shortTokens)
      expect(shortTokens).toBe(1) // "Hi" should be about 1 token
      expect(longTokens).toBeGreaterThan(15) // Long text should be many tokens
    })
  })

  describe('estimateTokensForMessages', () => {
    it('should include tool invocations in token count', () => {
      const messages: ThunderboltUIMessage[] = [
        {
          id: '1',
          role: 'user',
          parts: [{ type: 'text', text: 'Search for information' }],
        },
        {
          id: '2',
          role: 'assistant',
          parts: [
            { type: 'text', text: 'I will search for that.' },
            {
              type: 'tool-call',
              toolCallId: 'call_123',
              toolName: 'search',
              args: { query: 'test query' },
            } as any,
          ],
        },
      ] as ThunderboltUIMessage[]

      const tokens = estimateTokensForMessages(messages)
      expect(tokens).toBeGreaterThan(0)
      // Should include the tool call in the count
      const toolCallText = JSON.stringify({
        type: 'tool-call',
        toolCallId: 'call_123',
        toolName: 'search',
        args: { query: 'test query' },
      })
      const expectedMinTokens =
        estimateTokensForText('Search for information') +
        estimateTokensForText('I will search for that.') +
        estimateTokensForText(toolCallText)
      expect(tokens).toBeGreaterThan(expectedMinTokens)
    })

    it('should return 0 for empty messages array', () => {
      expect(estimateTokensForMessages([])).toBe(0)
    })

    it('should include overhead for system prompts and formatting', () => {
      const messages: ThunderboltUIMessage[] = [
        {
          id: '1',
          role: 'user',
          parts: [{ type: 'text', text: 'Hi' }],
        },
      ] as ThunderboltUIMessage[]

      const tokens = estimateTokensForMessages(messages)
      const textOnlyTokens = estimateTokensForText('Hi')

      expect(tokens).toBeGreaterThan(textOnlyTokens + 100) // Should include significant overhead
    })
  })
})
