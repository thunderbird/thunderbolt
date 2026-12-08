/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { ThunderboltUIMessage } from '@/types'
import { buildDebugTranscriptPayload } from './build-payload'
import {
  beginDebugTranscriptTurn,
  clearDebugTranscriptRecorder,
  finishDebugTranscriptTurn,
  recordDebugTranscriptFailure,
  recordDebugTranscriptSystemPrompts,
  setDebugTranscriptCaptureEnabled,
} from './recorder'

const metadata = {
  traceId: 'trace-notes',
  engine: 'pi' as const,
  modelId: 'model-1',
  modelName: 'Claude',
  provider: 'anthropic',
  agentId: 'built-in',
}

describe('buildDebugTranscriptPayload', () => {
  beforeEach(() => {
    setDebugTranscriptCaptureEnabled(true)
    clearDebugTranscriptRecorder()
  })
  afterEach(() => {
    setDebugTranscriptCaptureEnabled(false)
    clearDebugTranscriptRecorder()
  })

  it('walks persisted messages in order and staples notes on by user message id', () => {
    beginDebugTranscriptTurn({
      threadId: 'thread-1',
      traceId: 'trace-notes',
      engine: 'pi',
      model: { id: 'model-1', name: 'Claude', provider: 'anthropic' },
      agentId: 'built-in',
      userMessageId: 'user-middle',
    })
    recordDebugTranscriptSystemPrompts('thread-1', 'trace-notes', [
      'Use Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456',
    ])
    finishDebugTranscriptTurn('thread-1', 'trace-notes', 'success', 'pi')
    const messages: ThunderboltUIMessage[] = [
      { id: 'user-first', role: 'user', parts: [{ type: 'text', text: 'First question' }] },
      { id: 'assistant-first', role: 'assistant', parts: [{ type: 'text', text: 'First answer' }] },
      {
        id: 'user-middle',
        role: 'user',
        parts: [{ type: 'text', text: 'Middle question' }],
        metadata: { debugTranscript: metadata },
      },
      {
        id: 'assistant-middle',
        role: 'assistant',
        parts: [{ type: 'text', text: 'Persisted middle answer' }],
        metadata: { debugTranscript: metadata },
      },
      { id: 'user-last', role: 'user', parts: [{ type: 'text', text: 'Last question' }] },
      { id: 'assistant-last', role: 'assistant', parts: [{ type: 'text', text: 'Last answer' }] },
    ]

    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages,
      authSession: { user: { id: 'user-1', email: 'user@example.com', isAnonymous: false } },
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns.map(({ userMessageId, source }) => ({ userMessageId, source }))).toEqual([
      { userMessageId: 'user-first', source: 'persisted' },
      { userMessageId: 'user-middle', source: 'live' },
      { userMessageId: 'user-last', source: 'persisted' },
    ])
    expect(payload.turns[1]?.assistantOutput?.text).toBe('Persisted middle answer')
    expect(payload.turns[1]?.systemPrompts).toEqual([
      expect.objectContaining({ text: 'Use Authorization: [redacted]', attempt: 1 }),
    ])
    expect(payload.identity).toEqual({ userId: 'user-1', email: 'user@example.com' })
    expect(payload.capture).toEqual({
      capturedAt: '2026-08-18T12:00:00.000Z',
      appVersion: '1.2.3',
      platform: 'web',
      recorderDisabled: false,
    })
  })

  it('attaches the note matching authoritative retry metadata', () => {
    beginDebugTranscriptTurn({
      threadId: 'thread-1',
      traceId: 'trace-abandoned',
      engine: 'legacy',
      model: { id: 'model-1', name: 'Claude', provider: 'anthropic' },
      agentId: 'built-in',
      userMessageId: 'user-retry',
    })
    recordDebugTranscriptFailure('thread-1', 'trace-abandoned', {
      errorClass: 'OldError',
      message: 'abandoned attempt',
    })
    finishDebugTranscriptTurn('thread-1', 'trace-abandoned', 'error', 'legacy')
    beginDebugTranscriptTurn({
      threadId: 'thread-1',
      traceId: 'trace-authoritative',
      engine: 'pi',
      model: { id: 'model-1', name: 'Claude', provider: 'anthropic' },
      agentId: 'built-in',
      userMessageId: 'user-retry',
    })
    recordDebugTranscriptFailure('thread-1', 'trace-authoritative', {
      errorClass: 'NewError',
      message: 'authoritative attempt',
    })
    finishDebugTranscriptTurn('thread-1', 'trace-authoritative', 'error', 'pi')
    const authoritativeMetadata = { ...metadata, traceId: 'trace-authoritative' }

    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        {
          id: 'user-retry',
          role: 'user',
          parts: [{ type: 'text', text: 'Retry this' }],
          metadata: { debugTranscript: authoritativeMetadata },
        },
        {
          id: 'assistant-retry',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Final answer' }],
          metadata: { debugTranscript: authoritativeMetadata },
        },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns[0]).toMatchObject({
      traceId: 'trace-authoritative',
      outcome: 'error',
      failures: [{ errorClass: 'NewError', message: 'authoritative attempt' }],
    })
  })

  it('extracts tools from persisted parts with optional duration metadata', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        { id: 'user-tools', role: 'user', parts: [{ type: 'text', text: 'Use tools' }] },
        {
          id: 'assistant-tools',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'lookup',
              toolCallId: 'call-timed',
              state: 'output-available',
              input: { query: 'status' },
              output: { status: 'ok' },
            },
            {
              type: 'dynamic-tool',
              toolName: 'notify',
              toolCallId: 'call-untimed',
              state: 'output-error',
              input: { message: 'hello' },
              errorText: 'failed',
            },
            {
              type: 'dynamic-tool',
              toolName: 'streaming',
              toolCallId: 'call-streaming',
              state: 'input-streaming',
              input: { partial: true },
            },
            {
              type: 'dynamic-tool',
              toolName: 'ready',
              toolCallId: 'call-ready',
              state: 'input-available',
              input: { ready: true },
            },
          ],
          metadata: { reasoningTime: { 'call-timed': 12 } },
        },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns[0]?.toolCalls).toEqual([
      {
        toolCallId: 'call-timed',
        name: 'lookup',
        arguments: { query: 'status' },
        result: { status: 'ok' },
        status: 'ok',
        durationMs: 12,
      },
      {
        toolCallId: 'call-untimed',
        name: 'notify',
        arguments: { message: 'hello' },
        result: 'failed',
        status: 'error',
        durationMs: null,
      },
      {
        toolCallId: 'call-streaming',
        name: 'streaming',
        arguments: { partial: true },
        result: null,
        status: 'incomplete',
        durationMs: null,
      },
      {
        toolCallId: 'call-ready',
        name: 'ready',
        arguments: { ready: true },
        result: null,
        status: 'incomplete',
        durationMs: null,
      },
    ])
  })

  it('keeps one turn and replaces an oversized tool value', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        { id: 'user-large-tool', role: 'user', parts: [{ type: 'text', text: 'Use the large tool' }] },
        {
          id: 'assistant-large-tool',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'large-result',
              toolCallId: 'call-large',
              state: 'output-available',
              input: { query: 'status' },
              output: { body: 'x'.repeat(1_600_000) },
            },
          ],
        },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns).toHaveLength(1)
    expect(payload.turns[0]?.toolCalls[0]?.result).toBe('[value too large]')
  })

  it('reconstructs an orphan assistant as a synthetic turn', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [{ id: 'assistant-orphan', role: 'assistant', parts: [{ type: 'text', text: 'Welcome' }] }],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns).toEqual([
      expect.objectContaining({
        traceId: 'persisted:assistant:assistant-orphan',
        userMessageId: null,
        assistantMessageId: 'assistant-orphan',
        userPrompt: { text: '', timestamp: null },
        assistantOutput: { text: 'Welcome', timestamp: null },
      }),
    ])
  })

  it('keeps an ask widget’s hidden answer turn, flagged', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        { id: 'user-1', role: 'user', parts: [{ type: 'text', text: 'Quiz me' }] },
        { id: 'quiz', role: 'assistant', parts: [{ type: 'text', text: 'Question' }] },
        { id: 'answers', role: 'user', parts: [{ type: 'text', text: 'SMTP' }], metadata: { askAnswers: true } },
        { id: 'feedback', role: 'assistant', parts: [{ type: 'text', text: 'Right' }] },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(
      payload.turns.map(({ userMessageId, userPrompt, askAnswers }) => ({ userMessageId, userPrompt, askAnswers })),
    ).toEqual([
      { userMessageId: 'user-1', userPrompt: { text: 'Quiz me', timestamp: null }, askAnswers: undefined },
      { userMessageId: 'answers', userPrompt: { text: 'SMTP', timestamp: null }, askAnswers: true },
    ])
  })

  it('sanitizes the assembled payload before returning it', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        {
          id: 'user-secret',
          role: 'user',
          parts: [{ type: 'text', text: 'Request failed with sk-proj-abcdefghijklmnopqrstuvwxyz123456' }],
        },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(payload.turns[0]?.userPrompt.text).toBe('Request failed with [redacted]')
  })

  it('drops oldest persisted turns until the payload is at most 1.5 MB', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 'thread-1',
      messages: [
        { id: 'user-large', role: 'user', parts: [{ type: 'text', text: 'x'.repeat(1_600_000) }] },
        { id: 'assistant-large', role: 'assistant', parts: [{ type: 'text', text: 'Large answer' }] },
        { id: 'user-recent', role: 'user', parts: [{ type: 'text', text: 'Recent question' }] },
        { id: 'assistant-recent', role: 'assistant', parts: [{ type: 'text', text: 'Recent answer' }] },
      ],
      authSession: null,
      appVersion: '1.2.3',
      platform: 'web',
      capturedAt: '2026-08-18T12:00:00.000Z',
    })

    expect(new TextEncoder().encode(JSON.stringify(payload)).byteLength).toBeLessThanOrEqual(1_500_000)
    expect(payload.turns.map(({ userMessageId }) => userMessageId)).toEqual(['user-recent'])
  })
  it('leaves identity blank when there is no session', () => {
    const payload = buildDebugTranscriptPayload({ threadId: 't', messages: [], authSession: null, appVersion: '1' })
    expect(payload.identity).toEqual({ userId: null, email: null })
  })

  it('leaves identity blank for an anonymous session with a generated id and email', () => {
    const payload = buildDebugTranscriptPayload({
      threadId: 't',
      messages: [],
      appVersion: '1',
      authSession: { user: { id: 'anon-id', email: 'anon@example.com', isAnonymous: true } },
    })
    expect(payload.identity).toEqual({ userId: null, email: null })
  })
})

it('redacts credentials in captured system prompts and failures before upload', () => {
  clearDebugTranscriptRecorder()
  setDebugTranscriptCaptureEnabled(true)
  try {
    const secret = crypto.randomUUID()
    const text = `Ordinary context {"client_secret":"${secret}"}`
    beginDebugTranscriptTurn({
      threadId: 'captured-thread',
      traceId: 'captured-trace',
      engine: 'pi',
      model: { id: 'model-1', name: 'Model', provider: 'test' },
      agentId: 'built-in',
      userMessageId: 'm1',
    })
    recordDebugTranscriptSystemPrompts('captured-thread', 'captured-trace', [text])
    recordDebugTranscriptFailure('captured-thread', 'captured-trace', { errorClass: 'ProviderError', message: text })
    const payload = buildDebugTranscriptPayload({
      threadId: 'captured-thread',
      authSession: null,
      appVersion: '1',
      platform: 'web',
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Ordinary question' }] }],
    })
    expect(JSON.stringify(payload).includes(secret)).toBe(false)
    expect(payload.turns[0]?.systemPrompts[0]?.text).toBe('Ordinary context {"client_secret":"[redacted]"}')
    expect(payload.turns[0]?.failures[0]?.message).toBe('Ordinary context {"client_secret":"[redacted]"}')
  } finally {
    clearDebugTranscriptRecorder()
    setDebugTranscriptCaptureEnabled(false)
  }
})

describe('buildDebugTranscriptPayload default appVersion', () => {
  const env = import.meta.env as Record<string, unknown>
  let savedVersion: unknown

  beforeEach(() => {
    savedVersion = env.VITE_APP_VERSION
  })

  afterEach(() => {
    // Assigning undefined to a Bun-backed env key would stringify it, so delete instead.
    if (savedVersion === undefined) {
      delete env.VITE_APP_VERSION
      return
    }
    env.VITE_APP_VERSION = savedVersion
  })

  const capturedVersion = () =>
    buildDebugTranscriptPayload({ threadId: 't', messages: [], authSession: null }).capture.appVersion

  it('records the build version', () => {
    env.VITE_APP_VERSION = '4.5.6'
    expect(capturedVersion()).toBe('4.5.6')
  })

  it('records unknown rather than a stringified undefined', () => {
    env.VITE_APP_VERSION = 'undefined'
    expect(capturedVersion()).toBe('unknown')
  })
})
