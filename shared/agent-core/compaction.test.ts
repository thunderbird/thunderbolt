/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  AgentHarness,
  estimateContextTokens,
  InMemorySessionRepo,
  prepareCompaction,
  DEFAULT_COMPACTION_SETTINGS,
} from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { buildOpenAiCompatModel, type OpenAiCompatFetch } from './openai-compat-model.ts'
import {
  createHarnessCompaction,
  estimatePromptOverhead,
  minimumContextWindowFor,
  NothingToCompactError,
  restoreCompaction,
  toCompactionStatus,
  type CompactionCheckpoint,
  type CompactionEvent,
} from './compaction.ts'
import { replyMarginTokens } from './reply-budget.ts'

/**
 * Where the fixture's 10K window compacts: the window less the 1,000-token (10%)
 * reply margin and the 2,000-token (20%) summary reserve, below 80%.
 */
const fixtureThreshold = 10_000 - replyMarginTokens(10_000) - 2_000

/** Where the fixture's 10K window leaves a reply fewer than 256 tokens, so compaction may not wait past it. */
const fixtureReplyLimit = 10_000 - replyMarginTokens(10_000) - 256

/** Prompt overhead that leaves 2,004 tokens of history under the threshold: just past room for a 1,000-token summary and its 1,000-token tail. */
const tightOverhead = fixtureThreshold - 2_004

/** About 2,400 tokens: enough history to clear the manual compaction floor on its own. */
const filler = 'Project detail. '.repeat(600)

/** Exercise Pi's real summarizer, serialization and session storage through a local provider fixture. */
const fixture = async (
  fetchOverride?: OpenAiCompatFetch,
  summaryText = '## Goal\nKeep the project decisions.',
  { contextWindow = 10_000, historyScale = 1 } = {},
) => {
  const requests: string[] = []
  const response = () =>
    new Response(
      [
        `data: {"id":"summary","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(summaryText)}},"finish_reason":null}]}`,
        'data: {"id":"summary","object":"chat.completion.chunk","created":1,"model":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":600,"completion_tokens":20,"total_tokens":620}}',
        'data: [DONE]',
        '',
      ].join('\n\n'),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  const { models, model } = buildOpenAiCompatModel({
    providerId: 'openai',
    modelId: 'test',
    baseURL: 'https://compaction.test/v1',
    apiKey: 'test',
    reasoning: false,
    supportsImages: true,
    contextWindow,
    fetch: async (input, init) => {
      requests.push(String(init?.body))
      return fetchOverride ? fetchOverride(input, init) : response()
    },
  })
  const session = await new InMemorySessionRepo().create({})
  const harness = new AgentHarness({ session, models, model, thinkingLevel: 'off', systemPrompt: 'Help.' })
  const compaction = createHarnessCompaction(harness, session)
  const seed = async (tokens: number) => {
    await harness.appendMessage({
      role: 'user',
      content: 'Old project detail. '.repeat(800 * historyScale),
      timestamp: 1,
    })
    await harness.appendMessage(fauxAssistantMessage('Old decisions. '.repeat(500 * historyScale)))
    await harness.appendMessage({ role: 'user', content: 'Keep working on the current task.', timestamp: 3 })
    const assistant = fauxAssistantMessage('Current response.')
    assistant.usage = {
      ...assistant.usage,
      input: Math.max(0, tokens - 10),
      output: Math.min(tokens, 10),
      totalTokens: tokens,
    }
    await harness.appendMessage(assistant)
  }
  return { session, harness, compaction, requests, seed }
}

/** Grow `f`'s conversation a turn at a time, preparing each request as a harness would. */
const growing = (f: Awaited<ReturnType<typeof fixture>>, overheadTokens: number) => {
  const append = async (text: string) => {
    await f.harness.appendMessage({ role: 'user', content: text, timestamp: 1 })
    await f.harness.appendMessage(fauxAssistantMessage('Noted'))
    return (await f.session.buildContext()).messages
  }
  const contextTokens = (messages: Awaited<ReturnType<typeof append>>) =>
    estimateContextTokens(messages).tokens + overheadTokens
  /** Add turns of about 400 tokens until the first summary, which waits for 2,000 tokens to summarize. */
  const compactOnce = async () => {
    for (let turn = 0; f.requests.length === 0 && turn < 20; turn++) {
      await f.compaction.prepareRequest(await append('Old detail. '.repeat(130)), { overheadTokens })
    }
    expect(f.requests).toHaveLength(1)
  }
  return { append, contextTokens, compactOnce }
}

describe('Pi context compaction', () => {
  it('omits image binaries only from the durable copy, across user, tool and custom messages', async () => {
    const f = await fixture()
    const image = { type: 'image' as const, data: 'LOCAL_IMAGE_BYTES', mimeType: 'image/png' }
    const original: CompactionCheckpoint = {
      version: 1,
      summary: 'Saved task',
      tokensBefore: 100,
      contextTokens: 50,
      retainedTail: [
        { role: 'user', content: [{ type: 'text', text: 'Question about image' }, image], timestamp: 1 },
        {
          role: 'toolResult',
          toolName: 'read',
          toolCallId: 'read-image',
          content: [image],
          details: { content: [image], structuredContent: { screenshot: image.data } },
          isError: false,
          timestamp: 2,
        },
        { role: 'custom', customType: 'attachment', content: [image], display: true, timestamp: 3 },
      ],
    }
    await restoreCompaction(f.session, original)
    const compaction = createHarnessCompaction(f.harness, f.session, original)
    const checkpoint = await compaction.checkpoint()
    expect(JSON.stringify(checkpoint)).not.toContain('LOCAL_IMAGE_BYTES')
    expect(checkpoint?.retainedTail.map((message) => 'content' in message && message.content)).toEqual([
      [
        { type: 'text', text: 'Question about image' },
        { type: 'text', text: '[Image omitted from saved context]' },
      ],
      [{ type: 'text', text: '[Image omitted from saved context]' }],
      [{ type: 'text', text: '[Image omitted from saved context]' }],
    ])
    expect(JSON.stringify((await f.session.buildContext()).messages)).toContain('LOCAL_IMAGE_BYTES')
    expect(original.retainedTail[1]).toHaveProperty('details.content.0.data', 'LOCAL_IMAGE_BYTES')
    expect(checkpoint?.retainedTail[1]).toHaveProperty('details', undefined)
    expect(image.data).toBe('LOCAL_IMAGE_BYTES')
    const restored = await fixture()
    await restoreCompaction(restored.session, JSON.parse(JSON.stringify(checkpoint)))
    expect(JSON.stringify((await restored.session.buildContext()).messages)).not.toContain('LOCAL_IMAGE_BYTES')
  })

  it('summarizes with custom instructions and preserves recent messages and the original history', async () => {
    const f = await fixture()
    await f.seed(8_100)
    const original = await f.session.getEntries()
    const checkpoint = await f.compaction.compact({ instructions: 'Preserve all project decisions' })
    expect(f.requests.join('\n')).toContain('Preserve all project decisions')
    expect(checkpoint.summary).toContain('Keep the project decisions')
    expect(checkpoint.contextTokens).toBeLessThan(8_100)
    expect(checkpoint.retainedTail.some((message) => message.role === 'user')).toBe(true)
    expect((await f.session.getEntries()).slice(0, original.length)).toEqual(original)
    const context = await f.session.buildContext()
    expect(context.messages[0].role).toBe('compactionSummary')
    expect(JSON.stringify(context.messages)).not.toContain('Old project detail.')
  })

  it.each([fixtureThreshold - 1, fixtureThreshold, fixtureThreshold + 1])(
    'leaves a small window room for the reply, compacting at %i tokens only from the threshold',
    async (tokens) => {
      const f = await fixture()
      await f.seed(tokens)
      const { messages } = await f.session.buildContext()
      await f.compaction.prepareRequest(messages, {})
      expect(f.requests.length > 0).toBe(tokens >= fixtureThreshold)
    },
  )

  it.each([102_399, 102_400])('checks the 80%% boundary of a 128K window at %i tokens', async (tokens) => {
    const f = await fixture(undefined, undefined, { contextWindow: 128_000, historyScale: 4 })
    await f.seed(tokens)
    const { messages } = await f.session.buildContext()
    await f.compaction.prepareRequest(messages, {})
    expect(f.requests.length > 0).toBe(tokens >= 102_400)
  })

  it('counts system and tool overhead and does not immediately recompact retained usage', async () => {
    const f = await fixture()
    await f.seed(0)
    const { messages } = await f.session.buildContext()
    const overheadTokens = fixtureThreshold - estimateContextTokens(messages).tokens
    const compacted = await f.compaction.prepareRequest(messages, { overheadTokens })
    const calls = f.requests.length
    await f.compaction.prepareRequest(compacted, { overheadTokens })
    expect(calls).toBeGreaterThan(0)
    expect(f.requests).toHaveLength(calls)
  })

  it('serves a short chat on a window too small to compact, sending no summary', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Continue', timestamp: 1 })
    const { messages } = await f.session.buildContext()
    // 5,500 tokens of overhead leave no room to compact in a 10K window, but the chat is still under its threshold.
    expect(await f.compaction.prepareRequest(messages, { overheadTokens: 5_500 })).toBe(messages)
    expect(f.requests).toHaveLength(0)
  })

  it('rejects a window with no room for a summary and the retained tail once a summary is needed', async () => {
    // A 1,000-token summary and its 1,000-token tail need 2,000 of the tokens under the threshold.
    const fits = await fixture()
    await fits.seed(fixtureThreshold + 100)
    await fits.compaction.prepareRequest((await fits.session.buildContext()).messages, {
      overheadTokens: fixtureThreshold - 2_000,
    })
    expect(fits.requests.length).toBeGreaterThan(0)

    const f = await fixture()
    await f.seed(fixtureThreshold + 100)
    const { messages } = await f.session.buildContext()
    const overheadTokens = fixtureThreshold - 1_999
    await expect(f.compaction.prepareRequest(messages, { overheadTokens })).rejects.toThrow(
      `This model's context window of 10000 tokens is too small for the instructions and tools (about ${overheadTokens} tokens). ` +
        `Choose a model with a window of at least ${minimumContextWindowFor(overheadTokens)} tokens`,
    )
    expect(f.requests).toHaveLength(0)
  })

  it('names the smallest window that leaves room for the prompt and tools', async () => {
    // 6,500 tokens of instructions and tools need a 1,000-token summary and a 1,332-token tail beside them.
    expect(minimumContextWindowFor(6_500)).toBe(13_312)
    // The CLI's prompt and tools, and the built-in agent's compact prompt with tool search.
    expect(minimumContextWindowFor(1_758)).toBeLessThanOrEqual(8_192)
    expect(minimumContextWindowFor(2_700)).toBeLessThanOrEqual(8_192)
    const f = await fixture(undefined, undefined, { contextWindow: 13_312 })
    await f.seed(9_000)
    const { messages } = await f.session.buildContext()
    // 9,000 reported tokens: under the 13,312 window's 9,318 threshold, over the 12,288 window's 8,602.
    expect(await f.compaction.prepareRequest(messages, { overheadTokens: 6_500 })).toBe(messages)
    await f.harness.setModel({ ...f.harness.getModel(), contextWindow: 12_288 })
    await expect(f.compaction.prepareRequest(messages, { overheadTokens: 6_500 })).rejects.toThrow('at least 13312')
  })

  it('waits for 2,000 tokens of new history after a compaction that leaves the context just under the threshold', async () => {
    // A small window where the summary, retained tail and overhead land just under
    // the threshold, as a coding agent's prompt does in a 16K window.
    const f = await fixture(undefined, 'Summary detail. '.repeat(150))
    const overheadTokens = tightOverhead
    const { append, contextTokens, compactOnce } = growing(f, overheadTokens)
    await compactOnce()
    const compacted = (await f.session.buildContext()).messages
    expect(contextTokens(compacted)).toBeLessThan(fixtureThreshold)

    // The next turn crosses the threshold again, but brings too little new history to summarize.
    const nextTurn = await append('New detail. '.repeat(200))
    expect(contextTokens(nextTurn)).toBeGreaterThanOrEqual(fixtureThreshold)
    expect(await f.compaction.prepareRequest(nextTurn, { overheadTokens })).toBe(nextTurn)
    expect(f.requests).toHaveLength(1)

    // 2,000 tokens past the compacted context, it summarizes again.
    const grown = await append('More detail. '.repeat(500))
    expect(contextTokens(grown) - contextTokens(compacted)).toBeGreaterThanOrEqual(2_000)
    await f.compaction.prepareRequest(grown, { overheadTokens })
    expect(f.requests).toHaveLength(2)
  })

  it('ends the post-compaction wait once the conversation is replaced', async () => {
    const f = await fixture(undefined, 'Summary detail. '.repeat(150))
    const overheadTokens = tightOverhead
    const { compactOnce, contextTokens } = growing(f, overheadTokens)
    await compactOnce()
    const compacted = contextTokens((await f.session.buildContext()).messages)

    // A shorter conversation, as after clearing it, then one with enough history to
    // summarize that is still short of the old conversation's wait.
    await f.compaction.prepareRequest([{ role: 'user', content: 'Start over', timestamp: 2 }], { overheadTokens })
    const fresh = Array.from({ length: 10 }, (_, index) => ({
      role: 'user' as const,
      content: 'Fresh detail. '.repeat(90),
      timestamp: 3 + index,
    }))
    expect(contextTokens(fresh)).toBeLessThan(compacted + 2_000)
    // Pi cuts from the session, so give it enough history that only the wait decides.
    for (let turn = 0; turn < 5; turn++) {
      await f.harness.appendMessage({ role: 'user', content: 'Session detail. '.repeat(200), timestamp: 20 + turn })
    }
    await f.compaction.prepareRequest(fresh, { overheadTokens })
    expect(f.requests).toHaveLength(2)
  })

  it('summarizes again before the backoff would starve the reply budget', async () => {
    const f = await fixture(undefined, 'Summary detail. '.repeat(250))
    const overheadTokens = tightOverhead
    const f2 = growing(f, overheadTokens)
    await f2.compactOnce()
    // A full 2,000-token wait would pass the point where the reply gets fewer than 256 tokens.
    const compacted = f2.contextTokens((await f.session.buildContext()).messages)
    expect(compacted + 2_000).toBeGreaterThan(fixtureReplyLimit)

    const grown = await f2.append('Mid detail. '.repeat(Math.ceil((fixtureReplyLimit - compacted) / 3) + 10))
    expect(f2.contextTokens(grown)).toBeGreaterThanOrEqual(fixtureReplyLimit)
    expect(f2.contextTokens(grown)).toBeLessThan(compacted + 2_000)
    await f.compaction.prepareRequest(grown, { overheadTokens })
    expect(f.requests).toHaveLength(2)
  })

  it('does not double-count overhead already included in provider usage', async () => {
    const f = await fixture()
    await f.seed(fixtureThreshold - 100)
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, { overheadTokens: 1_900 })
    expect(f.requests).toHaveLength(0)
  })

  it('counts prompt overhead before and after alike when the provider reports no usage', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Old project detail. '.repeat(800), timestamp: 1 })
    await f.harness.appendMessage(fauxAssistantMessage('Old decisions. '.repeat(500)))
    await f.harness.appendMessage({ role: 'user', content: 'Keep working.', timestamp: 3 })
    const { messages } = await f.session.buildContext()
    const overheadTokens = 2_000

    const checkpoint = await f.compaction.compact({ overheadTokens })

    expect(checkpoint.tokensBefore).toBe(estimateContextTokens(messages).tokens + overheadTokens)
    expect(checkpoint.contextTokens).toBeGreaterThan(overheadTokens)
    expect(checkpoint.contextTokens).toBeLessThan(checkpoint.tokensBefore)
  })

  it('answers nothing to compact for a manual request below 2,000 tokens of history', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'x'.repeat(7_900), timestamp: 1 })
    await f.harness.appendMessage(fauxAssistantMessage('I will.'))
    const events: CompactionEvent[] = []
    await expect(
      f.compaction.compact({ overheadTokens: 50_000, onStatus: (event) => events.push(event) }),
    ).rejects.toThrow(NothingToCompactError)
    expect(f.requests).toHaveLength(0)
    expect(events).toEqual([])
    expect(f.compaction.revision).toBe(0)
  })

  it('can compact a short conversation manually, including the custom instructions', async () => {
    const f = await fixture(undefined, undefined, { contextWindow: 40_000 })
    await f.harness.appendMessage({ role: 'user', content: 'x'.repeat(8_000), timestamp: 1 })
    await f.harness.appendMessage({ role: 'user', content: 'Remember my preference', timestamp: 2 })
    await f.harness.appendMessage(fauxAssistantMessage('I will.'))
    const checkpoint = await f.compaction.compact({ instructions: 'Keep preferences' })
    expect(f.requests.join('\n')).toContain('Remember my preference')
    expect(f.requests.join('\n')).toContain('Keep preferences')
    expect(checkpoint.retainedTail).toEqual([])
  })

  it('does not summarize away a fresh request that crosses the threshold on its own', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: `Repeat this exactly: ${'x'.repeat(8_400)}`, timestamp: 1 })
    const { messages } = await f.session.buildContext()
    expect(await f.compaction.prepareRequest(messages, { overheadTokens: 1_900 })).toEqual(messages)
    expect(f.requests).toHaveLength(0)
    expect(f.compaction.revision).toBe(0)
    const huge = [{ role: 'user' as const, content: 'x'.repeat(40_000), timestamp: 2 }]
    await expect(f.compaction.prepareRequest(huge, { overheadTokens: 1_900 })).rejects.toThrow('Context length')
    expect(f.requests).toHaveLength(0)
  })

  it('reports no status when there is nothing to summarize', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'x'.repeat(40_000), timestamp: 1 })
    const { messages } = await f.session.buildContext()
    const events: CompactionEvent[] = []
    const onStatus = (event: CompactionEvent) => events.push(event)
    await expect(f.compaction.prepareRequest(messages, { onStatus })).rejects.toThrow('Context length still exceeds')
    const empty = await fixture()
    await expect(empty.compaction.compact({ onStatus })).rejects.toThrow('Nothing to compact')
    expect(events).toEqual([])
  })

  it('passes the new checkpoint with the compacted event', async () => {
    const f = await fixture()
    await f.seed(8_100)
    const events: CompactionEvent[] = []
    const checkpoint = await f.compaction.compact({ onStatus: (event) => events.push(event) })
    expect(events).toEqual([{ status: 'compacting' }, { status: 'compacted', checkpoint }])
  })

  it('maps each event to the status a progress indicator shows', () => {
    const checkpoint: CompactionCheckpoint = {
      version: 1,
      summary: '',
      tokensBefore: 0,
      contextTokens: 0,
      retainedTail: [],
    }
    const events: CompactionEvent[] = [
      { status: 'compacting' },
      { status: 'compacted', checkpoint },
      { status: 'cancelled' },
      { status: 'failed', error: new Error('down'), rethrown: true },
    ]
    expect(events.map(toCompactionStatus)).toEqual(['compacting', 'compacted', 'idle', 'idle'])
  })

  it('estimates context tokens, adding overhead only until the provider reports usage', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Hello there', timestamp: 1 })
    const withoutUsage = await f.compaction.contextTokens(500)
    expect(withoutUsage).toBe((await f.compaction.contextTokens(0)) + 500)
    await f.seed(7_900)
    expect(await f.compaction.contextTokens(500)).toBe(await f.compaction.contextTokens(0))
  })

  it('restores a durable checkpoint and includes its retained context in another compaction', async () => {
    const f = await fixture()
    await f.seed(8_100)
    const checkpoint = JSON.parse(JSON.stringify(await f.compaction.compact()))
    const restored = await fixture(undefined, undefined, { contextWindow: 40_000 })
    await restoreCompaction(restored.session, checkpoint)
    const controller = createHarnessCompaction(restored.harness, restored.session, checkpoint)
    await restored.harness.appendMessage({ role: 'user', content: `Continue tomorrow. ${filler}`, timestamp: 5 })
    await restored.harness.appendMessage(fauxAssistantMessage('Of course.'))
    await controller.compact()
    expect(restored.requests.join('\n')).toContain('Keep the project decisions')
    expect(restored.requests.join('\n')).toContain('Keep working on the current task')
    expect(restored.requests.join('\n')).toContain('Continue tomorrow')
    expect(restored.requests.join('\n')).not.toContain('Old project detail.')
  })

  it('does not mutate session history when summary generation fails', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    await f.seed(8_100)
    const before = await f.session.getEntries()
    const events: CompactionEvent[] = []
    await expect(f.compaction.compact({ onStatus: (event) => events.push(event) })).rejects.toThrow()
    expect(await f.session.getEntries()).toEqual(before)
    expect(await f.compaction.checkpoint()).toBeUndefined()
    expect(events).toEqual([{ status: 'compacting' }, { status: 'failed', error: expect.any(Error), rethrown: true }])
  })

  it('continues with unchanged context when a proactive summary fails below the window limit', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    await f.seed(8_100)
    const before = await f.session.getEntries()
    const { messages } = await f.session.buildContext()
    const events: CompactionEvent[] = []
    expect(await f.compaction.prepareRequest(messages, { onStatus: (event) => events.push(event) })).toBe(messages)
    expect(await f.session.getEntries()).toEqual(before)
    expect(f.compaction.revision).toBe(0)
    // The prompt carries on, so this failed event is the only report of the outage.
    expect(events.map(({ status }) => status)).toEqual(['compacting', 'failed'])
    expect(events.at(-1)).toMatchObject({ error: expect.any(Error), rethrown: false })
  })

  it('waits for the context to grow by 5% of the window before retrying a failed proactive summary', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    // Low enough that a full growth step stays inside the reply-budget cap.
    await f.seed(fixtureThreshold + 600)
    const events: CompactionEvent[] = []
    const onStatus = (event: CompactionEvent) => events.push(event)
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, { onStatus })
    expect(f.requests).toHaveLength(1)

    // About 300 tokens: still short of the 500 (5% of 10K) the retry waits for.
    await f.harness.appendMessage({ role: 'user', content: 'Small step. '.repeat(100), timestamp: 5 })
    const { messages } = await f.session.buildContext()
    expect(await f.compaction.prepareRequest(messages, { onStatus })).toBe(messages)
    expect(f.requests).toHaveLength(1)
    expect(events.map(({ status }) => status)).toEqual(['compacting', 'failed'])

    await f.harness.appendMessage({ role: 'user', content: 'Larger step. '.repeat(100), timestamp: 6 })
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, { onStatus })
    expect(f.requests).toHaveLength(2)
    expect(events.map(({ status }) => status)).toEqual(['compacting', 'failed', 'compacting', 'failed'])
  })

  it('retries a failed proactive summary before the backoff would starve the reply budget', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    // A failure 250 tokens short of the reply limit would wait 500 tokens, past the
    // point where the reply gets fewer than 256 tokens.
    await f.seed(fixtureReplyLimit - 250)
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, {})
    expect(f.requests).toHaveLength(1)

    await f.harness.appendMessage({ role: 'user', content: 'Small step. '.repeat(100), timestamp: 5 })
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, {})
    expect(f.requests).toHaveLength(2)
  })

  it('retries a failed proactive summary once the prompt no longer fits the window', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    // The reply-budget cap keeps every backoff below the window (8,744 here), so
    // once the prompt no longer fits, the next request summarizes again, and the
    // turn fails when that summary fails too.
    await f.seed(9_800)
    await f.compaction.prepareRequest((await f.session.buildContext()).messages, {})
    expect(f.requests).toHaveLength(1)

    await f.harness.appendMessage({ role: 'user', content: 'Small step. '.repeat(100), timestamp: 5 })
    const { messages } = await f.session.buildContext()
    await expect(f.compaction.prepareRequest(messages, {})).rejects.toThrow()
    expect(f.requests).toHaveLength(2)
  })

  it('retries at once after the context drops below the threshold and fills up again', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    // Low enough that the 500-token backoff stays under the reply-budget cap, so only
    // the reset lets the third request through.
    await f.seed(fixtureThreshold + 600)
    const { messages } = await f.session.buildContext()
    await f.compaction.prepareRequest(messages, {})
    // A short context, as after a model switch or a cleared conversation, ends the wait.
    await f.compaction.prepareRequest(messages.filter(({ role }) => role === 'user').slice(-1), {})
    await f.compaction.prepareRequest(messages, {})
    expect(f.requests).toHaveLength(2)
  })

  it('drops a backoff from a larger window once the model switches to a smaller one', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }), undefined, {
      contextWindow: 40_000,
    })
    // 28,000 clears the 40K window's 27,904 threshold, so the failure waits for 30,000.
    await f.seed(28_000)
    const { messages } = await f.session.buildContext()
    await f.compaction.prepareRequest(messages, {})
    expect(f.requests).toHaveLength(1)

    // In a 32K window the same context is past its 21,504 threshold but still fits,
    // so only the stale 40K backoff would keep it from compacting.
    await f.harness.setModel({ ...f.harness.getModel(), contextWindow: 32_000 })
    await f.compaction.prepareRequest(messages, {})
    expect(f.requests).toHaveLength(2)
  })

  it.each(['manual', 'automatic'] as const)('keeps context intact for an empty %s summary', async (mode) => {
    const f = await fixture(undefined, '')
    await f.seed(8_100)
    const before = await f.session.getEntries()
    const { messages } = await f.session.buildContext()
    if (mode === 'manual') {
      await expect(f.compaction.compact()).rejects.toThrow('empty summary')
    } else {
      expect(await f.compaction.prepareRequest(messages, {})).toBe(messages)
    }
    expect(await f.session.getEntries()).toEqual(before)
    expect(f.compaction.revision).toBe(0)
    expect(await f.compaction.checkpoint()).toBeUndefined()
  })

  it('summarizes history and a split-turn prefix once while retaining exact tool pairs', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Earlier requirement: keep backups.', timestamp: 0 })
    await f.harness.appendMessage(fauxAssistantMessage('Acknowledged.'))
    await f.seed(8_100)
    const toolCall = { type: 'toolCall' as const, id: 'recent-call', name: 'read', arguments: { path: 'recent.ts' } }
    await f.harness.appendMessage({ ...fauxAssistantMessage(''), content: [toolCall] })
    await f.harness.appendMessage({
      role: 'toolResult',
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: [{ type: 'text', text: 'Recent exact evidence' }],
      isError: false,
      timestamp: 5,
    })
    const preparation = prepareCompaction(await f.session.getBranch(), {
      ...DEFAULT_COMPACTION_SETTINGS,
      reserveTokens: 2_000,
      keepRecentTokens: 1_000,
    })
    if (!preparation.ok || !preparation.value) {
      throw new Error('Expected a compaction cut')
    }
    expect(preparation.value.isSplitTurn).toBe(true)
    expect(preparation.value.messagesToSummarize.length).toBeGreaterThan(0)
    expect(preparation.value.turnPrefixMessages.length).toBeGreaterThan(0)
    const checkpoint = await f.compaction.compact()
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]).toContain('Earlier requirement: keep backups.')
    expect(f.requests[0]).toContain('Old project detail.')
    expect(checkpoint.retainedTail.map((message) => message.role)).toEqual(
      preparation.value.retainedTail.map((message) => message.role),
    )
    expect(checkpoint.retainedTail.at(-2)).toMatchObject({ role: 'assistant', content: [toolCall] })
    expect(checkpoint.retainedTail.at(-1)).toMatchObject({
      role: 'toolResult',
      toolCallId: 'recent-call',
      content: [{ type: 'text', text: 'Recent exact evidence' }],
    })
    expect(checkpoint.retainedTail).toContainEqual(
      expect.objectContaining({ role: 'user', content: 'Keep working on the current task.' }),
    )
  })

  it('preserves the exact file inventory when a short manual conversation is summarized whole', async () => {
    const f = await fixture(undefined, undefined, { contextWindow: 40_000 })
    await f.harness.appendMessage({ role: 'user', content: `Read and update the files. ${filler}`, timestamp: 1 })
    await f.harness.appendMessage({
      ...fauxAssistantMessage(''),
      content: [
        { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'a.ts' } },
        { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'a.ts' } },
        { type: 'toolCall', id: 'edit', name: 'edit', arguments: { path: 'b.ts' } },
        { type: 'toolCall', id: 'other', name: 'search', arguments: { path: 'not-a-file.ts' } },
        { type: 'toolCall', id: 'invalid', name: 'read', arguments: { path: 42 } },
      ],
    })
    await f.harness.appendMessage(fauxAssistantMessage('Done'))
    const checkpoint = await f.compaction.compact()
    expect(checkpoint.retainedTail).toEqual([])
    expect(checkpoint.files).toEqual({ readFiles: [], modifiedFiles: ['a.ts', 'b.ts'] })
    expect(checkpoint.summary).toEndWith('<modified-files>\na.ts\nb.ts\n</modified-files>')
  })

  it.each([false, true])('carries exact file paths into later compactions (restored: %s)', async (restore) => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Inspect the project', timestamp: 1 })
    await f.harness.appendMessage({
      ...fauxAssistantMessage(''),
      content: [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'original.ts' } }],
    })
    await f.seed(8_100)
    const first = await f.compaction.compact()
    expect(first.files).toEqual({ readFiles: ['original.ts'], modifiedFiles: [] })
    const current = restore ? await fixture() : f
    if (restore) {
      await restoreCompaction(current.session, JSON.parse(JSON.stringify(first)))
    }
    const controller = restore ? createHarnessCompaction(current.harness, current.session, first) : f.compaction
    await current.harness.appendMessage({ role: 'user', content: 'Now update the file', timestamp: 5 })
    await current.harness.appendMessage({
      ...fauxAssistantMessage(''),
      content: [{ type: 'toolCall', id: 'edit', name: 'edit', arguments: { path: 'original.ts' } }],
    })
    await current.harness.appendMessage(fauxAssistantMessage(`Updated. ${filler}`))
    const second = await controller.compact()
    expect(second.files).toEqual({ readFiles: [], modifiedFiles: ['original.ts'] })
    expect(second.summary).toEndWith('<modified-files>\noriginal.ts\n</modified-files>')
    await current.harness.appendMessage({ role: 'user', content: 'Continue', timestamp: 6 })
    await current.harness.appendMessage(fauxAssistantMessage(`Finished. ${filler}`))
    const third = await controller.compact()
    expect(third.files).toEqual(second.files)
    expect(third.summary).toEndWith('<modified-files>\noriginal.ts\n</modified-files>')
  })

  it.each([false, true])('validates summary text before adding a file inventory (empty: %s)', async (empty) => {
    const f = await fixture(undefined, empty ? '' : undefined)
    await f.harness.appendMessage({ role: 'user', content: 'Update the files.', timestamp: 0 })
    const operations = [
      ['read', 'z.ts'],
      ['read', 'a.ts'],
      ['write', 'a.ts'],
      ['edit', 'b.ts'],
    ] as const
    for (const [name, path] of operations) {
      const id = `${name}-${path}`
      await f.harness.appendMessage({
        ...fauxAssistantMessage(''),
        content: [{ type: 'toolCall', id, name, arguments: { path } }],
      })
      await f.harness.appendMessage({
        role: 'toolResult',
        toolCallId: id,
        toolName: name,
        content: [{ type: 'text', text: 'Done' }],
        isError: false,
        timestamp: 1,
      })
    }
    await f.seed(8_100)
    if (empty) {
      const before = await f.session.getEntries()
      await expect(f.compaction.compact()).rejects.toThrow('empty summary')
      expect(await f.session.getEntries()).toEqual(before)
      return
    }
    const checkpoint = await f.compaction.compact()
    expect(checkpoint.summary).toEndWith(
      '<read-files>\nz.ts\n</read-files>\n\n<modified-files>\na.ts\nb.ts\n</modified-files>',
    )
    expect(f.requests[0]).toContain('a.ts')
    expect(f.requests[0]).toContain('b.ts')
    expect(f.requests[0]).toContain('z.ts')
  })

  it('does not hide context transformation errors as recoverable provider outages', async () => {
    const f = await fixture()
    await f.seed(8_100)
    const failure = new Error('Invalid context transformation')
    await expect(
      f.compaction.prepareRequest((await f.session.buildContext()).messages, {
        transformMessage: () => {
          throw failure
        },
      }),
    ).rejects.toBe(failure)
    expect(f.requests).toHaveLength(0)
    expect(f.compaction.revision).toBe(0)
  })

  it('releases the operation when a status subscriber throws before summarization', async () => {
    const f = await fixture()
    await f.seed(8_100)
    await expect(
      f.compaction.compact({
        onStatus: ({ status }) => {
          if (status === 'compacting') {
            throw new Error('Subscriber failed')
          }
        },
      }),
    ).rejects.toThrow('Subscriber failed')
    expect(f.requests).toHaveLength(0)
    expect((await f.compaction.compact()).summary).toContain('Keep the project decisions')
  })

  it('does not send stale context when checkpoint publication fails after compaction', async () => {
    const f = await fixture()
    await f.seed(8_100)
    const failure = new Error('Could not publish checkpoint')
    const events: CompactionEvent['status'][] = []
    await expect(
      f.compaction.prepareRequest((await f.session.buildContext()).messages, {
        onStatus: ({ status }) => {
          events.push(status)
          if (status === 'compacted') {
            throw failure
          }
        },
      }),
    ).rejects.toBe(failure)
    expect(events).toEqual(['compacting', 'compacted'])
    expect(f.compaction.revision).toBe(1)
    expect((await f.session.buildContext()).messages[0].role).toBe('compactionSummary')
  })

  it('reports a failed automatic summary when the original context no longer fits', async () => {
    const f = await fixture(async () => new Response('unavailable', { status: 503 }))
    await f.seed(10_000)
    const events: CompactionEvent[] = []
    await expect(
      f.compaction.prepareRequest((await f.session.buildContext()).messages, {
        onStatus: (event) => events.push(event),
      }),
    ).rejects.toThrow()
    // The request fails with this error, so listeners must not report the context as kept.
    expect(events.at(-1)).toMatchObject({ status: 'failed', rethrown: true })
  })

  it('never falls back to sending a cancelled automatic summary request', async () => {
    const controller = new AbortController()
    const f = await fixture(async () => {
      controller.abort()
      return new Response('unavailable', { status: 503 })
    })
    await f.seed(8_100)
    await expect(
      f.compaction.prepareRequest((await f.session.buildContext()).messages, { signal: controller.signal }),
    ).rejects.toThrow()
    expect(f.compaction.revision).toBe(0)
  })

  it('restores a legacy v1 checkpoint without a file inventory and preserves its summary for a prefix-only cut', async () => {
    const f = await fixture()
    const checkpoint: CompactionCheckpoint = {
      version: 1,
      summary: 'Prior decision: preserve the payment protocol.',
      tokensBefore: 8_000,
      contextTokens: 20,
      retainedTail: [],
    }
    await restoreCompaction(f.session, checkpoint)
    await f.harness.appendMessage({ role: 'user', content: 'Implement the next step.', timestamp: 1 })
    await f.harness.appendMessage(fauxAssistantMessage('Recent implementation detail. '.repeat(300)))
    const controller = createHarnessCompaction(f.harness, f.session, checkpoint)
    const next = await controller.compact()
    expect(f.requests).toHaveLength(1)
    expect(f.requests[0]).toContain(checkpoint.summary)
    expect(f.requests[0]).toContain('Implement the next step.')
    expect(next.retainedTail).toHaveLength(1)
  })

  it('surfaces oversized retained context after one compaction attempt', async () => {
    const f = await fixture()
    await f.harness.appendMessage({ role: 'user', content: 'Analyze the result.', timestamp: 1 })
    await f.harness.appendMessage(fauxAssistantMessage('Large retained result. '.repeat(2_200)))
    await expect(f.compaction.prepareRequest((await f.session.buildContext()).messages, {})).rejects.toThrow(
      'Context length still exceeds',
    )
    expect(f.requests).toHaveLength(1)
  })

  it('cancels the real summary request, rejects overlapping compaction and preserves history', async () => {
    const started = Promise.withResolvers<void>()
    const f = await fixture(async (_input, init) => {
      started.resolve()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    })
    await f.seed(8_100)
    const before = await f.session.getEntries()
    const events: CompactionEvent[] = []
    const pending = f.compaction.compact({ onStatus: (event) => events.push(event) })
    await started.promise
    await expect(f.compaction.compact()).rejects.toThrow('already running')
    await expect(f.compaction.prepareRequest((await f.session.buildContext()).messages, {})).rejects.toThrow(
      'already running',
    )
    f.compaction.abort()
    await expect(pending).rejects.toThrow()
    expect(await f.session.getEntries()).toEqual(before)
    expect(events).toEqual([{ status: 'compacting' }, { status: 'cancelled' }])
  })

  it('starts the post-compaction wait from a restored checkpoint, so a rebuilt harness does not summarize again', async () => {
    const overheadTokens = 4_000
    // A 20K window compacts at 14,000 tokens. The checkpoint left 13,100, so the wait runs to 15,100.
    const checkpoint: CompactionCheckpoint = {
      version: 1,
      summary: 'Saved task.',
      tokensBefore: 17_100,
      contextTokens: 13_100,
      retainedTail: [],
    }
    const rebuild = async () => {
      const f = await fixture(undefined, undefined, { contextWindow: 20_000 })
      await restoreCompaction(f.session, checkpoint)
      for (let turn = 0; turn < 13; turn++) {
        await f.harness.appendMessage({ role: 'user', content: 'Session detail. '.repeat(200), timestamp: turn })
      }
      return f
    }
    const f = await rebuild()
    const { messages } = await f.session.buildContext()
    const tokens = estimateContextTokens(messages).tokens + overheadTokens
    expect(tokens).toBeGreaterThanOrEqual(14_000)
    expect(tokens).toBeLessThan(15_100)

    await createHarnessCompaction(f.harness, f.session, checkpoint).prepareRequest(messages, { overheadTokens })
    expect(f.requests).toHaveLength(0)
    // Without the checkpoint, the same history is worth a summary.
    const fresh = await rebuild()
    await createHarnessCompaction(fresh.harness, fresh.session).prepareRequest(messages, { overheadTokens })
    expect(fresh.requests).toHaveLength(1)
  })

  it('does not summarize less than 2,000 tokens of history until the request no longer fits', async () => {
    const f = await fixture()
    const overheadTokens = tightOverhead
    const { append, contextTokens } = growing(f, overheadTokens)
    for (let turn = 0; turn < 4; turn++) {
      await f.compaction.prepareRequest(await append('Old detail. '.repeat(130)), { overheadTokens })
    }
    // Past the threshold, but Pi would summarize only what lies beyond the 1,000-token tail.
    const crossed = await append('New detail. '.repeat(200))
    expect(contextTokens(crossed)).toBeGreaterThanOrEqual(fixtureThreshold)
    expect(await f.compaction.prepareRequest(crossed, { overheadTokens })).toBe(crossed)
    expect(f.requests).toHaveLength(0)

    // Past the reply limit the reply would starve, so even a small summary goes ahead.
    const full = await append('x'.repeat(6_400))
    expect(contextTokens(full)).toBeGreaterThanOrEqual(fixtureReplyLimit)
    await f.compaction.prepareRequest(full, { overheadTokens })
    expect(f.requests).toHaveLength(1)
  })

  it('clears old tool output before summarizing, and keeps it cleared', async () => {
    const f = await fixture()
    const toolResult = (toolCallId: string, text: string, timestamp: number) => ({
      role: 'toolResult' as const,
      toolCallId,
      toolName: 'read',
      content: [{ type: 'text' as const, text }],
      isError: false,
      timestamp,
    })
    await f.harness.appendMessage({ role: 'user', content: 'Read the files', timestamp: 1 })
    await f.harness.appendMessage(toolResult('old', 'a'.repeat(26_400), 2))
    await f.harness.appendMessage(toolResult('recent', 'b'.repeat(4_400), 3))
    await f.harness.appendMessage({ role: 'user', content: 'Now compare them', timestamp: 4 })
    const { messages } = await f.session.buildContext()
    expect(estimateContextTokens(messages).tokens).toBeGreaterThanOrEqual(fixtureThreshold)

    const prepared = await f.compaction.prepareRequest(messages, {})
    // The context meter counts what the request sends, not the saved full output.
    // Checked first: toMatchObject below writes its matchers into `prepared`.
    expect(await f.compaction.contextTokens(0)).toBe(estimateContextTokens(prepared).tokens)
    expect(await f.compaction.contextTokens(0)).toBeLessThan(estimateContextTokens(messages).tokens)
    const output = (request: typeof prepared, id: string) =>
      request.find((message) => message.role === 'toolResult' && message.toolCallId === id)
    expect(output(prepared, 'old')).toMatchObject({
      content: [{ type: 'text', text: expect.stringContaining('Old tool output cleared') }],
    })
    // The newest 1,000 tokens (10% of the window) stay as they were.
    expect(output(prepared, 'recent')).toEqual(output(messages, 'recent'))
    expect(f.requests).toHaveLength(0)
    expect(JSON.stringify((await f.session.buildContext()).messages)).toContain('a'.repeat(26_400))
    // Below the threshold now, the request still leaves it cleared, so the prompt stays stable.
    expect(output(await f.compaction.prepareRequest(messages, {}), 'old')).toEqual(output(prepared, 'old'))
  })

  it('refuses an empty session without sending a summary request', async () => {
    const f = await fixture()
    await expect(f.compaction.compact()).rejects.toThrow('Nothing to compact')
    expect(f.requests).toHaveLength(0)
  })
})

describe('estimatePromptOverhead', () => {
  it('counts the system prompt and tool schemas at three characters per token', () => {
    const tool = { name: 'read', description: 'Read a file', parameters: { type: 'object' } }
    const schemaChars = JSON.stringify([tool]).length
    // Runtime fields such as `execute` are not part of the request, so they don't count.
    const liveTool = { ...tool, execute: () => {} }

    expect(estimatePromptOverhead('x'.repeat(300), [])).toBe(Math.ceil((300 + 2) / 3))
    expect(estimatePromptOverhead('', [liveTool])).toBe(Math.ceil(schemaChars / 3))
  })
})
