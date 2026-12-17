/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText } from 'ai'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type OpenAI from 'openai'
import { connectionsFrom } from '@/test-utils/deployment-connections'
import {
  createInferenceAttemptTracker,
  createManagedProviderConnection,
  getAnthropicMessagesClient,
  getInferenceClient,
  wasRefusedOnEveryAttempt,
} from './client'

const anthropic = { id: 'deployment-anthropic', url: 'https://anthropic.test/', key: 'anthropic-key' }
const fireworks = { id: 'deployment-fireworks', url: 'https://api.fireworks.ai/inference/v1', key: 'fireworks-key' }

const anthropicReply = {
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-test',
  content: [{ type: 'text', text: 'Hi' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 1 },
}

describe('createManagedProviderConnection', () => {
  it('points each provider at its /v1 root with its own key', () => {
    expect(createManagedProviderConnection('anthropic', anthropic)).toEqual(
      expect.objectContaining({ apiKey: 'anthropic-key', baseURL: 'https://anthropic.test/v1/' }),
    )
    expect(createManagedProviderConnection('fireworks', fireworks)).toEqual(
      expect.objectContaining({ apiKey: 'fireworks-key', baseURL: 'https://api.fireworks.ai/inference/v1' }),
    )
  })

  it('routes an AI SDK provider through fetchFn with per-attempt telemetry', async () => {
    const fetchFn = mock(async (_input: RequestInfo | URL) =>
      Response.json(anthropicReply, { headers: { 'x-ratelimit-remaining': '9' } }),
    )
    const logger = { info: mock() }
    const connection = createManagedProviderConnection('anthropic', anthropic, {
      fetchFn: fetchFn as unknown as typeof fetch,
      logger,
    })

    const { text } = await generateText({ model: createAnthropic(connection)('claude-test'), prompt: 'Hello' })

    expect(text).toBe('Hi')
    expect(String(fetchFn.mock.calls[0][0])).toBe('https://anthropic.test/v1/messages')
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'inference_upstream_attempt',
        provider: 'anthropic',
        source: 'chat',
        host: 'anthropic.test',
        status: 200,
        rate_limit_headers: { 'x-ratelimit-remaining': '9' },
      }),
      'Inference upstream attempt',
    )
  })
})

describe('getInferenceClient and getAnthropicMessagesClient', () => {
  it('refuse a provider whose connection reads as not configured', async () => {
    const none = connectionsFrom({})
    await expect(getInferenceClient('fireworks', none)).rejects.toThrow('Fireworks is not configured')
    await expect(getAnthropicMessagesClient(none)).rejects.toThrow('Anthropic is not configured')
  })

  it('send the Messages call to the stored API root, with one slash before v1', async () => {
    const fetchFn = mock(async (_input: RequestInfo | URL) => Response.json(anthropicReply))
    const client = await getAnthropicMessagesClient(connectionsFrom({ anthropic }), {
      fetchFn: fetchFn as unknown as typeof fetch,
    })
    await client.messages.create({ model: 'claude-test', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })
    expect(String(fetchFn.mock.calls[0][0])).toBe('https://anthropic.test/v1/messages')
    expect(new Headers((fetchFn.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get('x-api-key')).toBe(
      'anthropic-key',
    )
  })
})

describe('the managed clients and the server env', () => {
  const serverEnv = {
    ANTHROPIC_AUTH_TOKEN: 'env-auth-token-must-not-be-sent',
    ANTHROPIC_CUSTOM_HEADERS:
      'Authorization: Bearer env-custom-must-not-be-sent\nX-Server-Secret: env-custom-must-not-be-sent',
    OPENAI_ORG_ID: 'env-org-must-not-be-sent',
    OPENAI_PROJECT_ID: 'env-project-must-not-be-sent',
    OPENAI_ADMIN_KEY: 'env-admin-key-must-not-be-sent',
    OPENAI_CUSTOM_HEADERS:
      'Authorization: Bearer env-custom-must-not-be-sent\nX-Server-Secret: env-custom-must-not-be-sent',
  }
  /** Every header value a request carried, to scan for the env's. */
  const carried = (headers: Headers) => JSON.stringify([...headers])
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const [name, value] of Object.entries(serverEnv)) {
      saved[name] = process.env[name]
      process.env[name] = value
    }
  })

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  /** A fetch that records each request's headers and answers like the provider. */
  const recording = () => {
    const sent: Headers[] = []
    const fetchFn = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Request(input, init).headers)
      return Response.json(anthropicReply)
    })
    return { sent, fetchFn: fetchFn as unknown as typeof fetch }
  }

  it('sends none of it from the Messages client: only the stored key', async () => {
    const { sent, fetchFn } = recording()
    const client = await getAnthropicMessagesClient(connectionsFrom({ anthropic }), { fetchFn })
    await client.messages.create({ model: 'claude-test', max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })
    expect(sent[0].get('authorization')).toBeNull()
    expect(sent[0].get('x-api-key')).toBe('anthropic-key')
    expect(carried(sent[0])).not.toContain('must-not-be-sent')
  })

  it('sends none of it from the OpenAI-compatible client', async () => {
    const { sent, fetchFn } = recording()
    const { client } = await getInferenceClient('fireworks', connectionsFrom({ fireworks }), { fetchFn })
    await (client as OpenAI).chat.completions
      .create({ model: 'm', messages: [{ role: 'user', content: 'Hi' }] })
      .catch(() => undefined)
    expect(sent[0].get('authorization')).toBe('Bearer fireworks-key')
    expect(carried(sent[0])).not.toContain('must-not-be-sent')
  })
})

describe('wasRefusedOnEveryAttempt', () => {
  it('is true only for an error with a status when every attempt got an answer', () => {
    const answered = createInferenceAttemptTracker()
    const unanswered = { ...createInferenceAttemptTracker(), hadUnansweredAttempt: true }

    expect(wasRefusedOnEveryAttempt({ status: 429 }, answered)).toBe(true)
    // An earlier attempt that got no answer may have run, whatever the last one returned.
    expect(wasRefusedOnEveryAttempt({ status: 429 }, unanswered)).toBe(false)
    // A connection error or timeout carries no status.
    expect(wasRefusedOnEveryAttempt({}, answered)).toBe(false)
  })
})
