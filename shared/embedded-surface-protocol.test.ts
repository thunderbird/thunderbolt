/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { z } from 'zod'

import {
  boundStructuredValue,
  classifyEspMessage,
  espGuestCapabilitiesSchema,
  espInitializeParamsSchema,
  espLimits,
  espProtocolMarker,
  espRuntimeErrorParamsSchema,
  parseEach,
} from './embedded-surface-protocol'

const envelope = { jsonrpc: '2.0', protocol: espProtocolMarker, sessionId: 's1' } as const

describe('classifyEspMessage', () => {
  it('ignores traffic without the protocol marker', () => {
    expect(classifyEspMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBeNull()
    expect(classifyEspMessage('hello')).toBeNull()
    expect(classifyEspMessage(null)).toBeNull()
    expect(classifyEspMessage([envelope])).toBeNull()
  })

  it('classifies requests, notifications, successes and failures', () => {
    expect(classifyEspMessage({ ...envelope, id: 1, method: 'tools/list', params: {} })).toEqual({
      kind: 'request',
      id: 1,
      method: 'tools/list',
      params: {},
      sessionId: 's1',
    })
    expect(classifyEspMessage({ ...envelope, method: 'ui/notifications/error' })).toMatchObject({
      kind: 'notification',
      method: 'ui/notifications/error',
    })
    expect(classifyEspMessage({ ...envelope, id: 'a', result: null })).toMatchObject({
      kind: 'success',
      id: 'a',
      result: null,
    })
    expect(classifyEspMessage({ ...envelope, id: 2, error: { code: -32601, message: 'nope' } })).toMatchObject({
      kind: 'failure',
      id: 2,
      error: { code: -32601, message: 'nope' },
    })
  })

  it('treats a message carrying both method and result as an invalid request, keeping its id', () => {
    expect(classifyEspMessage({ ...envelope, id: 3, method: 'x', result: 1 })).toEqual({
      kind: 'invalid',
      shape: 'request',
      id: 3,
      sessionId: 's1',
    })
  })

  it('treats a reply carrying both result and error, or neither, as an invalid reply', () => {
    expect(classifyEspMessage({ ...envelope, id: 4, result: 1, error: { code: 1, message: '' } })).toEqual({
      kind: 'invalid',
      shape: 'reply',
      id: 4,
      sessionId: 's1',
    })
    expect(classifyEspMessage({ ...envelope, id: 5 })).toEqual({
      kind: 'invalid',
      shape: 'reply',
      id: 5,
      sessionId: 's1',
    })
  })

  it('treats a reply failing its schema as an invalid reply, keeping its id', () => {
    expect(classifyEspMessage({ ...envelope, id: 6, error: { code: 'oops', message: 'bad' } })).toEqual({
      kind: 'invalid',
      shape: 'reply',
      id: 6,
      sessionId: 's1',
    })
    expect(classifyEspMessage({ ...envelope, jsonrpc: '1.0', id: 7, result: 1 })).toEqual({
      kind: 'invalid',
      shape: 'reply',
      id: 7,
      sessionId: 's1',
    })
  })

  it('treats a notification failing its schema as an invalid request with no id', () => {
    expect(classifyEspMessage({ ...envelope, method: '' })).toEqual({
      kind: 'invalid',
      shape: 'request',
      id: null,
      sessionId: 's1',
    })
  })

  it('reports no id when the id itself is unusable', () => {
    expect(classifyEspMessage({ ...envelope, id: { nested: true }, method: 'x' })).toMatchObject({
      kind: 'invalid',
      id: null,
    })
    expect(classifyEspMessage({ ...envelope, id: 1.5, method: 'x' })).toMatchObject({ kind: 'invalid', id: null })
  })

  it('rejects the wrong jsonrpc version', () => {
    expect(classifyEspMessage({ ...envelope, jsonrpc: '1.0', id: 1, method: 'x' })).toMatchObject({
      kind: 'invalid',
      id: 1,
    })
  })

  it('clamps a long error message instead of dropping the reply', () => {
    const message = classifyEspMessage({ ...envelope, id: 6, error: { code: -32603, message: 'x'.repeat(5_000) } })
    expect(message?.kind).toBe('failure')
    expect(message?.kind === 'failure' && message.error.message.length).toBe(espLimits.errorMessage)
  })

  it('carries an absent session id as undefined rather than rejecting', () => {
    const { sessionId: _, ...sessionless } = envelope
    expect(classifyEspMessage({ ...sessionless, id: 1, method: 'ui/initialize' })).toMatchObject({
      kind: 'request',
      sessionId: undefined,
    })
  })
})

describe('espGuestCapabilitiesSchema', () => {
  it('strips unknown keys so a newer guest still handshakes', () => {
    expect(espGuestCapabilitiesSchema.parse({ tools: true, teleport: true })).toEqual({ tools: true })
  })

  it('reads a malformed flag as undeclared instead of failing the handshake', () => {
    expect(espGuestCapabilitiesSchema.parse({ tools: 'yes', context: true })).toEqual({ context: true })
  })

  it('keeps known DOM actions and drops unknown or duplicate ones', () => {
    expect(
      espGuestCapabilitiesSchema.parse({ dom: { snapshot: true, actions: ['click', 'eval', 'click', 3, 'fill'] } }),
    ).toEqual({ dom: { snapshot: true, actions: ['click', 'fill'] } })
  })

  it('keeps the known DOM actions of an over-long list instead of dropping them all', () => {
    const actions = ['click', 'fill', ...Array.from({ length: 100 }, () => 'junk')]
    expect(espGuestCapabilitiesSchema.parse({ dom: { actions } })).toEqual({ dom: { actions: ['click', 'fill'] } })
  })

  it('defaults to no capabilities when absent or not an object', () => {
    expect(espGuestCapabilitiesSchema.parse(undefined)).toEqual({})
    expect(espGuestCapabilitiesSchema.parse('all')).toEqual({})
  })
})

describe('espInitializeParamsSchema', () => {
  const valid = { protocolVersion: 1, surface: 'mini-app', name: 'Finance', capabilities: { tools: true } }

  it('accepts a minimal handshake', () => {
    expect(espInitializeParamsSchema.parse(valid)).toEqual({
      protocolVersion: 1,
      surface: 'mini-app',
      name: 'Finance',
      capabilities: { tools: true },
    })
  })

  it('clamps a long name rather than dropping the handshake', () => {
    expect(espInitializeParamsSchema.parse({ ...valid, name: 'n'.repeat(500) }).name).toHaveLength(espLimits.title)
  })

  it('rejects an unknown surface kind', () => {
    expect(espInitializeParamsSchema.safeParse({ ...valid, surface: 'desktop' }).success).toBe(false)
  })
})

describe('parseEach', () => {
  it('keeps valid members when a sibling is invalid', () => {
    expect(parseEach(z.number(), [1, 'two', 3], 10)).toEqual({ items: [1, 3], dropped: 1 })
  })

  it('counts members past the limit as dropped', () => {
    expect(parseEach(z.number(), [1, 2, 3, 4], 2)).toEqual({ items: [1, 2], dropped: 2 })
  })
})

describe('boundStructuredValue', () => {
  it('passes a value within budget through unchanged', () => {
    const value = { a: [1, 2] }
    expect(boundStructuredValue(value, 100)).toEqual({ status: 'ok', value })
  })

  it('withholds an over-limit value with a reason instead of truncating it', () => {
    const result = boundStructuredValue({ text: 'x'.repeat(50) }, 20)
    expect(result.status).toBe('withheld')
    expect(result.status === 'withheld' && result.reason).toContain('20-character limit')
  })

  it('withholds values JSON cannot represent instead of throwing', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(boundStructuredValue(cyclic, 1_000)).toEqual({ status: 'withheld', reason: 'not JSON-serialisable' })
    expect(boundStructuredValue(10n, 1_000)).toEqual({ status: 'withheld', reason: 'not JSON-serialisable' })
    expect(boundStructuredValue(() => 1, 1_000)).toEqual({ status: 'withheld', reason: 'not JSON-serialisable' })
  })

  it('returns what it measured, so structured-clone types cannot pass as {}', () => {
    const big = new Map([['payload', 'x'.repeat(10_000)]])
    expect(boundStructuredValue(big, 20)).toEqual({ status: 'ok', value: {} })
    expect(boundStructuredValue({ bytes: new ArrayBuffer(1_000_000) }, 20)).toEqual({
      status: 'ok',
      value: { bytes: {} },
    })
  })

  it('treats an absent value as within budget', () => {
    expect(boundStructuredValue(undefined, 0)).toEqual({ status: 'ok', value: undefined })
  })
})

describe('espRuntimeErrorParamsSchema', () => {
  it('clamps an over-long message rather than rejecting the notification', () => {
    const parsed = espRuntimeErrorParamsSchema.parse({ message: 'x'.repeat(espLimits.runtimeError + 1) })
    expect(parsed.message).toHaveLength(espLimits.runtimeError)
  })

  it('rejects an empty or missing message', () => {
    expect(espRuntimeErrorParamsSchema.safeParse({ message: '' }).success).toBe(false)
    expect(espRuntimeErrorParamsSchema.safeParse({}).success).toBe(false)
  })
})
