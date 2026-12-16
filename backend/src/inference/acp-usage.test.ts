/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { maxPostgresInteger } from '@/db/limits'
import { describe, expect, it, spyOn } from 'bun:test'
import { observeAgentUsage } from './acp-usage'

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

const turnResult = (usage: JsonValue, stopReason = 'end_turn') =>
  JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason, usage } })

const validResponse = turnResult({ inputTokens: 3725, outputTokens: 29, totalTokens: 3754 })

describe('observeAgentUsage', () => {
  it('reads the usage from a turn result', () => {
    expect(observeAgentUsage(validResponse)).toEqual({ inputTokens: 3725, outputTokens: 29, totalTokens: 3754 })
  })

  it('accepts a string id and extension fields', () => {
    const response = JSON.stringify({
      jsonrpc: '2.0',
      id: 'req-1',
      extra: true,
      result: { stopReason: 'end_turn', _meta: { a: 1 }, usage: { inputTokens: 1, outputTokens: 2, extra: 3 } },
    })

    expect(observeAgentUsage(response)).toEqual({ inputTokens: 1, outputTokens: 2, totalTokens: 3 })
  })

  it('accepts a null id, which ACP allows on a request', () => {
    const response = JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      result: { stopReason: 'end_turn', usage: { inputTokens: 3725, outputTokens: 29, totalTokens: 3754 } },
    })

    expect(observeAgentUsage(response)).toEqual({ inputTokens: 3725, outputTokens: 29, totalTokens: 3754 })
  })

  it('counts a cancelled turn that carries usage', () => {
    expect(observeAgentUsage(turnResult({ inputTokens: 5, outputTokens: 1, totalTokens: 6 }, 'cancelled'))).toEqual({
      inputTokens: 5,
      outputTokens: 1,
      totalTokens: 6,
    })
  })

  it('sums input and output when the agent sends no total', () => {
    expect(observeAgentUsage(turnResult({ inputTokens: 10, outputTokens: 4 }))).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
    })
  })

  it('counts the rest of a turn when ACP sends null for a cache count', () => {
    const usage = { inputTokens: 10, outputTokens: 4, cachedReadTokens: null, cachedWriteTokens: 6 }
    expect(observeAgentUsage(turnResult(usage))).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      cacheWriteTokens: 6,
      totalTokens: 20,
    })
  })

  it('keeps cache reads and writes separate from input and respects the reported total', () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 633,
      cachedReadTokens: 500,
      cachedWriteTokens: 20,
      thoughtTokens: 3,
    }

    expect(observeAgentUsage(turnResult(usage))).toEqual({
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 633,
      cacheReadTokens: 500,
      cacheWriteTokens: 20,
    })
  })

  it('sums all four counts up to the Postgres integer limit', () => {
    const usage = { inputTokens: 1, outputTokens: 2, cachedReadTokens: maxPostgresInteger - 6, cachedWriteTokens: 3 }
    expect(observeAgentUsage(turnResult(usage))?.totalTokens).toBe(maxPostgresInteger)
    expect(observeAgentUsage(turnResult({ ...usage, cachedWriteTokens: 4 }))).toBeNull()
    expect(observeAgentUsage(turnResult({ ...usage, cachedWriteTokens: 6, totalTokens: 10 }))).toBeNull()
  })

  it('accepts the Postgres integer limit exactly', () => {
    const usage = { inputTokens: maxPostgresInteger, outputTokens: 0 }

    expect(observeAgentUsage(turnResult(usage))?.totalTokens).toBe(maxPostgresInteger)
  })

  it.each([
    ['a streaming notice', JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: {} } })],
    ['a result without usage', JSON.stringify({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } })],
    [
      'a result without stopReason',
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { usage: { inputTokens: 1, outputTokens: 1 } } }),
    ],
    [
      'an error response',
      JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'stopReason usage' } }),
    ],
    ['invalid JSON', '{"stopReason": nope'],
    ['empty text', ''],
    ['binary noise', '\u0000\u0001�"stopReason"'],
    ['a JSON null', 'null "stopReason"'],
    ['a JSON array', '["stopReason"]'],
    ['a JSON string', '"stopReason"'],
    [
      'a bare result object',
      JSON.stringify({ result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } }),
    ],
    [
      'a result without the jsonrpc version',
      JSON.stringify({ id: 1, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } }),
    ],
    [
      'a result under another jsonrpc version',
      JSON.stringify({
        jsonrpc: '1.0',
        id: 1,
        result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      }),
    ],
    [
      'a result without an id',
      JSON.stringify({
        jsonrpc: '2.0',
        result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      }),
    ],
    [
      'a notification that carries a result',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'session/update',
        result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      }),
    ],
    [
      'a response that carries both an error and a result',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32000, message: 'failed' },
        result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      }),
    ],
    [
      'a notice that has the key but no result',
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
      }),
    ],
  ])('returns nothing for %s', (_label, message) => {
    expect(observeAgentUsage(message)).toBeNull()
  })

  it('returns nothing for a binary frame, even one holding a valid response', () => {
    const bytes = new TextEncoder().encode(validResponse)

    expect(observeAgentUsage(bytes.buffer)).toBeNull()
    expect(observeAgentUsage(Buffer.from(validResponse))).toBeNull()
    expect(observeAgentUsage(new ArrayBuffer(0))).toBeNull()
    expect(observeAgentUsage(new Blob([validResponse]))).toBeNull()
    expect(observeAgentUsage(new SharedArrayBuffer(8))).toBeNull()
  })

  it('does not parse a streaming notice that lacks the key', () => {
    const notice = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { text: 'hi' } } })
    const parse = spyOn(JSON, 'parse')

    try {
      expect(observeAgentUsage(notice)).toBeNull()
      expect(parse).not.toHaveBeenCalled()
    } finally {
      parse.mockRestore()
    }
  })

  it.each([
    ['negative input', { inputTokens: -1, outputTokens: 1 }],
    ['negative output', { inputTokens: 1, outputTokens: -1 }],
    ['negative cache reads', { inputTokens: 1, outputTokens: 1, cachedReadTokens: -1 }],
    ['fractional cache writes', { inputTokens: 1, outputTokens: 1, cachedWriteTokens: 0.5 }],
    ['oversized cache reads', { inputTokens: 1, outputTokens: 1, cachedReadTokens: maxPostgresInteger + 1 }],
    ['fractional input', { inputTokens: 1.5, outputTokens: 1 }],
    ['text input', { inputTokens: '10', outputTokens: 1 }],
    ['missing output', { inputTokens: 10 }],
    ['null input', { inputTokens: null, outputTokens: 1 }],
    ['input over the Postgres integer', { inputTokens: maxPostgresInteger + 1, outputTokens: 1 }],
    ['negative total', { inputTokens: 1, outputTokens: 1, totalTokens: -2 }],
    ['fractional total', { inputTokens: 1, outputTokens: 1, totalTokens: 2.5 }],
    ['total over the Postgres integer', { inputTokens: 1, outputTokens: 1, totalTokens: maxPostgresInteger + 1 }],
    ['summed total over the Postgres integer', { inputTokens: maxPostgresInteger, outputTokens: 1 }],
    ['usage that is not an object', 7],
  ])('returns nothing for %s', (_label, usage) => {
    expect(observeAgentUsage(turnResult(usage))).toBeNull()
  })
})
