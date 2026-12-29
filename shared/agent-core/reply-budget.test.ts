/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  estimatePayloadTokens,
  installReplyBudget,
  minimumReplyMarginTokens,
  piReplyMarginTokens,
  replyMarginTokens,
  widenReplyBudget,
} from './reply-budget.ts'

/** A payload of about `tokens` estimated input tokens. */
const payloadOf = (tokens: number, extra: Record<string, unknown> = {}) => {
  const base = { model: 'm', messages: [{ role: 'user', content: '' }], ...extra }
  const padding = tokens * 3 - JSON.stringify(base).length
  return { ...base, messages: [{ role: 'user', content: 'x'.repeat(Math.max(0, padding)) }] }
}

describe('replyMarginTokens', () => {
  it('keeps 10% of the window, between the floor and Pi’s margin', () => {
    expect(replyMarginTokens(8_192)).toBe(820)
    expect(replyMarginTokens(16_384)).toBe(1_639)
    expect(replyMarginTokens(2_048)).toBe(minimumReplyMarginTokens)
    expect(replyMarginTokens(200_000)).toBe(piReplyMarginTokens)
  })
})

describe('widenReplyBudget', () => {
  const model = { contextWindow: 8_192, maxTokens: 0 }

  it('raises max_tokens to what the window leaves after the input and the margin', () => {
    const payload = payloadOf(5_000, { max_tokens: 1 })
    const widened = widenReplyBudget(model, payload) as { max_tokens: number }
    expect(widened.max_tokens).toBe(8_192 - estimatePayloadTokens(payload) - 820)
  })

  it('sizes max_completion_tokens the same way', () => {
    const payload = payloadOf(2_000, { max_completion_tokens: 100 })
    const widened = widenReplyBudget(model, payload) as { max_completion_tokens: number }
    expect(widened.max_completion_tokens).toBe(8_192 - estimatePayloadTokens(payload) - 820)
  })

  it('caps the reply at the model’s output limit', () => {
    const payload = payloadOf(1_000, { max_tokens: 100 })
    expect(widenReplyBudget({ contextWindow: 8_192, maxTokens: 2_000 }, payload)).toMatchObject({ max_tokens: 2_000 })
  })

  it('never lowers what Pi asked for', () => {
    const payload = payloadOf(1_000, { max_tokens: 32_000 })
    expect(widenReplyBudget({ contextWindow: 200_000, maxTokens: 32_000 }, payload)).toBe(payload)
  })

  it('leaves the payload alone without a window or a reply-size field', () => {
    const sized = payloadOf(1_000, { max_tokens: 1 })
    expect(widenReplyBudget({ contextWindow: 0, maxTokens: 0 }, sized)).toBe(sized)
    const unsized = payloadOf(1_000)
    expect(widenReplyBudget(model, unsized)).toBe(unsized)
  })

  it('does not raise the reply when the input already fills the window', () => {
    const payload = payloadOf(7_800, { max_tokens: 1 })
    expect(widenReplyBudget(model, payload)).toBe(payload)
  })
})

describe('installReplyBudget', () => {
  it('rewrites every provider payload and returns the unsubscribe', () => {
    const handlers: ((event: { model: typeof model; payload: unknown }) => { payload: unknown })[] = []
    const model = { contextWindow: 8_192, maxTokens: 0 }
    const unsubscribe = () => {}
    const harness = {
      on: (event: string, handler: (typeof handlers)[number]) => {
        expect(event).toBe('before_provider_payload')
        handlers.push(handler)
        return unsubscribe
      },
    }
    expect(installReplyBudget(harness as never)).toBe(unsubscribe)
    const payload = payloadOf(4_000, { max_tokens: 1 })
    expect(handlers[0]({ model, payload }).payload).toMatchObject({
      max_tokens: 8_192 - estimatePayloadTokens(payload) - 820,
    })
  })
})
