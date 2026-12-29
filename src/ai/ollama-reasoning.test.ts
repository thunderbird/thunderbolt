/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, spyOn } from 'bun:test'
import { createMockModel } from '@/test-utils/chat-store-mocks'
import { http, makeResponsePromise } from '@/lib/http'
import { preferredReasoningEffort } from '@shared/reasoning-effort'
import { createOllamaReasoningLoader, ollamaMetadataUrl, parseOllamaReasoningCapabilities } from './ollama-reasoning'

const metadata = {
  capabilities: ['completion', 'thinking', 'tools'],
  thinking: { values: [false, 'off', 'low', 'high', 'xhigh'], default: 'high' },
}
const model = createMockModel({
  id: 'ollama-qwen',
  name: 'Qwen',
  provider: 'custom',
  url: 'http://localhost:11434/v1',
  model: 'qwen4:latest',
  apiKey: null,
})

describe('Ollama reasoning discovery', () => {
  it('uses the exact configured origin; rejects unrelated URLs', () => {
    expect(ollamaMetadataUrl(model.url)?.href).toBe('http://localhost:11434/api/show')
    expect(ollamaMetadataUrl('http://127.0.0.1:1234')?.href).toBe('http://127.0.0.1:1234/api/show')
    expect(ollamaMetadataUrl('http://[::1]:11434/v1/')?.href).toBe('http://[::1]:11434/api/show')
    for (const url of [
      'https://example.com/v1',
      'http://localhost.example.com/v1',
      'http://localhost:11434/other/v1',
      'http://u:p@localhost/v1',
      'http://localhost/v1?x=1',
    ]) {
      expect(ollamaMetadataUrl(url)).toBeUndefined()
    }
  })

  it('exposes Qwen4’s named levels and actual default instead of inventing Medium or Max', () => {
    const capabilities = parseOllamaReasoningCapabilities(metadata)
    expect(capabilities).toEqual({ efforts: ['none', 'low', 'high', 'xhigh'], defaultEffort: 'high' })
    expect(preferredReasoningEffort(undefined, capabilities)).toBe('high')
    expect(preferredReasoningEffort('low', capabilities)).toBe('low')
  })

  it('handles a boolean toggle, false-only models, unknown names, and missing metadata', () => {
    const toggle = parseOllamaReasoningCapabilities({
      capabilities: ['thinking'],
      thinking: { values: [false, true], default: true },
    })
    expect(toggle).toEqual({ efforts: ['none', 'high'], kind: 'toggle', defaultEffort: 'high' })
    expect(
      parseOllamaReasoningCapabilities({ capabilities: ['thinking'], thinking: { values: [false], default: false } })
        .efforts,
    ).toEqual([])
    expect(
      parseOllamaReasoningCapabilities({
        capabilities: ['thinking'],
        thinking: { values: ['low', 'future'], default: 'future' },
      }).efforts,
    ).toEqual([])
    expect(parseOllamaReasoningCapabilities({ capabilities: ['completion'] }).efforts).toEqual([])
    expect(parseOllamaReasoningCapabilities({ thinking: metadata.thinking }).efforts).toEqual([])
  })

  it('sends only the model name and caches successful metadata per endpoint and model', async () => {
    const post = spyOn(http, 'post').mockImplementation(() =>
      makeResponsePromise(Promise.resolve(new Response(JSON.stringify(metadata)))),
    )
    try {
      const load = createOllamaReasoningLoader()
      expect((await load(model)).efforts).toEqual(['none', 'low', 'high', 'xhigh'])
      expect((await load(model)).defaultEffort).toBe('high')
      expect(post).toHaveBeenCalledTimes(1)
      expect(post.mock.calls[0]?.[0]).toBe('http://localhost:11434/api/show')
      expect(post.mock.calls[0]?.[1]).toMatchObject({
        json: { model: 'qwen4:latest' },
        credentials: 'omit',
        redirect: 'error',
      })
      await load({ ...model, url: 'http://127.0.0.1:11435/v1' })
      await load({ ...model, model: 'other' })
      expect(post).toHaveBeenCalledTimes(3)
      await load({ ...model, url: 'https://remote.example/v1' })
      expect(post).toHaveBeenCalledTimes(3)
    } finally {
      post.mockRestore()
    }
  })

  it('does not cache an unavailable server or block future discovery', async () => {
    const post = spyOn(http, 'post')
      .mockImplementationOnce(() => makeResponsePromise(Promise.reject(new Error('offline'))))
      .mockImplementationOnce(() => makeResponsePromise(Promise.resolve(new Response(JSON.stringify(metadata)))))
    try {
      const load = createOllamaReasoningLoader()
      expect((await load(model)).efforts).toEqual([])
      expect((await load(model)).efforts).toEqual(['none', 'low', 'high', 'xhigh'])
      expect(post).toHaveBeenCalledTimes(2)
    } finally {
      post.mockRestore()
    }
  })
})
