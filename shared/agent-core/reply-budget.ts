/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A reply budget that scales with the model's context window.
 *
 * Pi sizes each reply as `window - estimated input - 4096` (pi-ai's fixed
 * `CONTEXT_SAFETY_TOKENS`, which it neither exports nor lets callers change, as
 * of 1.10.0). The margin covers its rough input estimate, and it suits large
 * windows, but on an 8K model it reserves half the window: once the input passes
 * about 4K tokens Pi asks for a one-token reply. Upstream closed the reports of
 * this without a fix (earendil-works/pi#12820, #12821).
 *
 * {@link installReplyBudget} re-sizes the reply in the provider payload with a
 * margin of 10% of the window, between {@link minimumReplyMarginTokens} and Pi's
 * 4096, and compaction plans with the same {@link replyMarginTokens}. It only ever
 * raises what Pi asked for, so windows of 40K and up are unchanged.
 */

import type { AgentHarness } from '@earendil-works/pi-agent-core'

/** Pi's fixed reply margin (pi-ai `CONTEXT_SAFETY_TOKENS`), and this margin's ceiling. */
export const piReplyMarginTokens = 4096

/** The smallest margin, so a tiny window still allows for some error in the input estimate. */
export const minimumReplyMarginTokens = 512

/** Share of the window kept free beyond the estimated input. */
const replyMarginRatio = 0.1

/**
 * Tokens to keep free beyond the estimated input when sizing a reply: 10% of
 * the window, at least {@link minimumReplyMarginTokens} and at most Pi's 4096.
 *
 * @param contextWindow - the model's context window in tokens
 */
export const replyMarginTokens = (contextWindow: number): number =>
  Math.min(piReplyMarginTokens, Math.max(minimumReplyMarginTokens, Math.ceil(contextWindow * replyMarginRatio)))

/**
 * Estimate a provider payload's input tokens from its JSON: about three
 * characters per token, the divisor `estimatePromptOverhead` uses. JSON quoting
 * and keys make this run high, which is the safe direction: an undercount would
 * let input and reply together overrun the window.
 *
 * @param payload - the provider request body, without its reply-size field mattering
 */
export const estimatePayloadTokens = (payload: unknown): number => Math.ceil(JSON.stringify(payload).length / 3)

/** The reply-size fields Pi writes: Anthropic and most OpenAI-compatible servers, then OpenAI's newer name. */
const replySizeFields = ['max_tokens', 'max_completion_tokens'] as const

type ReplySizedModel = { readonly contextWindow: number; readonly maxTokens: number }

/**
 * The payload with its reply size raised to `window - input - margin`, capped
 * at the model's own output limit. Returns the payload unchanged when the
 * window is unknown, the payload has no reply-size field, or Pi already asked
 * for at least as much.
 *
 * @param model - the request's model: its context window and output limit
 * @param payload - the provider request body Pi built
 */
export const widenReplyBudget = (model: ReplySizedModel, payload: unknown): unknown => {
  if (!(model.contextWindow > 0) || typeof payload !== 'object' || payload === null) {
    return payload
  }
  const body = payload as Record<string, unknown>
  const field = replySizeFields.find((name) => typeof body[name] === 'number')
  if (!field) {
    return payload
  }
  const current = body[field] as number
  const room = model.contextWindow - estimatePayloadTokens(payload) - replyMarginTokens(model.contextWindow)
  const budget = Math.min(model.maxTokens > 0 ? model.maxTokens : room, room)
  return budget > current ? { ...body, [field]: budget } : payload
}

/**
 * Re-size every reply on `harness` with {@link widenReplyBudget}.
 *
 * @param harness - the harness whose provider payloads to adjust
 * @returns the unsubscribe
 */
export const installReplyBudget = (harness: Pick<AgentHarness, 'on'>): (() => void) =>
  harness.on('before_provider_payload', ({ model, payload }) => ({ payload: widenReplyBudget(model, payload) }))
