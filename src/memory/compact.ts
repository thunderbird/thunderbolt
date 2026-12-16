/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { extractReasoningMiddleware, generateText, wrapLanguageModel } from 'ai'
import type { PiModelDescriptor } from '@shared/agent-core'
import { reasoningEfforts, type ReasoningCapabilities, type ReasoningEffort } from '@shared/reasoning-effort'
import { resolvePiModel } from '@/acp/built-in-adapter'
import { resolveReasoningEffortFromCatalog } from '@/ai/reasoning-effort'
import { createModel } from '@/ai/fetch'
import type { Model, ModelProfile } from '@/types'
import type { FetchFn } from '@/lib/proxy-fetch'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { effectiveMemoryBytes, fitsMemoryContext } from './context'
import { buildMemoryCompactionPrompt, buildMemoryCompactionRetryPrompt } from './instructions'
import { canCompactMemories, memoryByteLength } from './limits'

/** Room for the longest rewrite plus low-effort reasoning; never above a model's own cap. */
const maxOutputTokens = 16_384
/** Endpoints without catalog metadata get the cap the OpenAI-compatible path already sends; their own
 *  default can be far lower (MLX-LM: 512 tokens) and cut a valid rewrite off. */
const maxUnknownOutputTokens = 8_192
/** Each pass gets its own deadline, so a slow pass cannot leave the next one without time. */
const passTimeoutMs = 90_000
/** Passes after the first, each on the previous draft that is still too long. On a 12 KB prose memory,
 *  DeepSeek V4.1 Flash fit in 1 of 14 runs with one retry, 9 of 14 with two, and 10 of 14 with three. */
const maxRetryPasses = 2

/**
 * Why Compact has no proposal: the draft is not shorter than the original, is shorter but still over the
 * limit, was cut off at the output limit, the request failed, or a pass ran past its deadline.
 */
export type MemoryCompactionFailure = 'notShorter' | 'tooLong' | 'incomplete' | 'request' | 'timeout'

/** A compaction that produced no proposal; the settings page explains each reason differently. */
export class MemoryCompactionError extends Error {
  readonly reason: MemoryCompactionFailure
  constructor(reason: MemoryCompactionFailure, options?: ErrorOptions) {
    super(`Memory compaction failed: ${reason}`, options)
    this.name = 'MemoryCompactionError'
    this.reason = reason
  }
}

/** Bound model input separately so an oversized import can be shortened safely. */
export const validateMemoryCompactionInput = (content: string): void => {
  if (!canCompactMemories(content)) {
    throw new Error('Memory must contain text and fit within 24 KiB before compacting.')
  }
}

type JudgedDraft = { draft: string; problem: MemoryCompactionFailure | null }

/** Judge a draft against the original document, the same way for every pass. */
const judgeDraft = (text: string, before: string): JudgedDraft => {
  const draft = text.trim()
  if (!draft) {
    return { draft, problem: 'incomplete' }
  }
  if (memoryByteLength(draft) >= memoryByteLength(before)) {
    return { draft, problem: 'notShorter' }
  }
  return { draft, problem: fitsMemoryContext(draft) ? null : 'tooLong' }
}

/** Return an accepted draft or throw its compaction failure reason. */
const toProposal = ({ draft, problem }: JudgedDraft): string => {
  if (problem) {
    throw new MemoryCompactionError(problem)
  }
  return draft
}

/** Check size and completion shape; semantic preservation still requires user review. */
export const parseMemoryCompaction = (text: string, before: string): string => toProposal(judgeDraft(text, before))

/**
 * Off where the model can turn thinking off, because reasoning shares the output budget and slows a plain
 * rewrite; otherwise its lowest level. `reasoningEfforts` runs from none upward, and the capabilities are the
 * ones the chat reasoning picker offers, so Compact never sends a level chat would not. Unknown models get
 * nothing, so their endpoint keeps its own default.
 */
export const compactionReasoningEffort = ({ efforts }: ReasoningCapabilities): ReasoningEffort | undefined =>
  reasoningEfforts.find((effort) => efforts.includes(effort))

type AgentCore = typeof import('@shared/agent-core')

/**
 * Build the Pi model for one rewrite. OpenAI-wire models get the exact effort at the request boundary, as
 * chat sends it; output room is large enough that low reasoning cannot starve the answer.
 */
export const buildCompactionModel = (
  core: AgentCore,
  descriptor: PiModelDescriptor,
  effort: ReasoningEffort | undefined,
) => {
  const getReasoningEffort = () => effort
  // With no effort Pi would encode Off, which a model whose reasoning is mandatory rejects; send no field.
  const hasEffort = effort !== undefined
  const { models, model } =
    descriptor.kind === 'anthropic'
      ? core.buildAnthropicModel(descriptor)
      : descriptor.kind === 'confidential'
        ? core.buildConfidentialModel({
            ...descriptor,
            reasoning: descriptor.reasoning && hasEffort,
            getReasoningEffort,
          })
        : core.buildOpenAiCompatModel({
            ...descriptor,
            reasoning: descriptor.reasoning && hasEffort,
            getReasoningEffort,
          })
  return {
    models,
    model,
    options: {
      maxTokens: Math.min(model.maxTokens, maxOutputTokens),
      // Pi has no off level: an omitted one is off, which the Anthropic path sends as disabled thinking.
      reasoning: effort === 'none' ? undefined : effort,
      maxRetries: 0,
    },
  }
}

type Rewrite = (systemPrompt: string, content: string, signal: AbortSignal) => Promise<string>
type LoadModel = () => Promise<{ model: Model; profile: ModelProfile | null }>

/** Rewrite through the AI SDK, for models Pi cannot serve (for example a keyless local endpoint). */
const aiSdkRewrite = async (model: Model, getProxyFetch: () => FetchFn): Promise<Rewrite> => {
  const languageModel = wrapLanguageModel({
    model: await createModel(model, getProxyFetch),
    middleware: extractReasoningMiddleware({ tagName: 'think', startWithReasoning: Boolean(model.startWithReasoning) }),
  })
  const generate = async (system: string, content: string, abortSignal: AbortSignal) => {
    try {
      return await generateText({
        model: languageModel,
        system,
        prompt: content,
        abortSignal,
        maxOutputTokens: maxUnknownOutputTokens,
        maxRetries: 0,
      })
    } catch (error) {
      abortSignal.throwIfAborted()
      throw new MemoryCompactionError('request', { cause: error })
    }
  }
  return async (system, content, abortSignal) => {
    const result = await generate(system, content, abortSignal)
    abortSignal.throwIfAborted()
    if (result.finishReason === 'length') {
      throw new MemoryCompactionError('incomplete')
    }
    const localStop =
      result.finishReason === 'other' && [undefined, 'end', 'eos_token'].includes(result.rawFinishReason)
    if (result.finishReason !== 'stop' && !localStop) {
      throw new MemoryCompactionError('request')
    }
    return result.text
  }
}

/** Connect to the model through Pi, or through the AI SDK when Pi cannot serve it. */
const connectRewrite = async (
  model: Model,
  profile: ModelProfile | null,
  getProxyFetch: () => FetchFn,
  signal: AbortSignal,
): Promise<Rewrite> => {
  // The multi-megabyte agent runtime must remain behind its existing lazy boundary.
  const core = await import('@shared/agent-core')
  signal.throwIfAborted()
  const resolved = await resolvePiModel(core, { selectedModel: model, getProxyFetch }, profile)
  signal.throwIfAborted()
  if (!resolved) {
    return aiSdkRewrite(model, getProxyFetch)
  }
  const effort = await resolveReasoningEffortFromCatalog(model, compactionReasoningEffort)
  signal.throwIfAborted()
  const { models, model: piModel, options } = buildCompactionModel(core, resolved.descriptor, effort)
  return async (systemPrompt, content, abortSignal) => {
    const messages = [{ role: 'user' as const, content, timestamp: Date.now() }]
    const stream = models.streamSimple(piModel, { systemPrompt, messages }, { ...options, signal: abortSignal })
    const result = await stream.result()
    abortSignal.throwIfAborted()
    if (result.stopReason === 'length') {
      throw new MemoryCompactionError('incomplete')
    }
    // Only a normal stop is a finished rewrite; a tool call ends the reply before the document.
    if (result.stopReason !== 'stop') {
      throw new MemoryCompactionError('request')
    }
    return result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('')
  }
}

/**
 * Resolve the connection once, so every pass reaches the same endpoint with the same settings. A setup
 * failure (the selected model is gone, a missing API key) is a failed request; an unreachable OpenRouter or
 * Tinfoil capability catalog falls back as chat does, sending no effort.
 */
const bindRewrite = async (
  loadModel: LoadModel,
  getProxyFetch: () => FetchFn,
  signal: AbortSignal,
): Promise<Rewrite> => {
  try {
    const { model, profile } = await loadModel()
    signal.throwIfAborted()
    return await connectRewrite(model, profile, getProxyFetch, signal)
  } catch (error) {
    signal.throwIfAborted()
    throw error instanceof MemoryCompactionError ? error : new MemoryCompactionError('request', { cause: error })
  }
}

/**
 * Run one step under its own deadline. The step is raced against the signal, so a step that cannot take
 * one (a provider lookup waiting on a lock) still ends the pass on time.
 */
const withDeadline = async <T>(
  signal: AbortSignal,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  const passSignal = AbortSignal.any([signal, deadline.signal])
  const aborted = Promise.withResolvers<never>()
  const onAbort = () => aborted.reject(passSignal.reason)
  passSignal.addEventListener('abort', onAbort, { once: true })
  try {
    passSignal.throwIfAborted()
    return await Promise.race([run(passSignal), aborted.promise])
  } catch (error) {
    if (deadline.signal.aborted && !signal.aborted) {
      throw new MemoryCompactionError('timeout', { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timer)
    passSignal.removeEventListener('abort', onAbort)
  }
}

/**
 * Ask the selected chat model for a shorter draft without giving it any tools. A draft that shrank but
 * still does not fit gets another pass on that draft, told how far over the limit it is, up to
 * `maxRetryPasses` times.
 */
export const compactMemories = async ({
  content,
  loadModel,
  getProxyFetch,
  signal,
  timeoutMs = passTimeoutMs,
}: {
  content: string
  /** Read inside the first pass's deadline, so a stalled database read cannot hold Compact open. */
  loadModel: LoadModel
  getProxyFetch: () => FetchFn
  signal?: AbortSignal
  /** Deadline for each pass. */
  timeoutMs?: number
}): Promise<string> => {
  validateMemoryCompactionInput(content)
  const abortSignal = AbortSignal.any([getIdentitySignal(), ...(signal ? [signal] : [])])
  abortSignal.throwIfAborted()
  const { rewrite, first } = await withDeadline(abortSignal, timeoutMs, async (passSignal) => {
    const rewrite = await bindRewrite(loadModel, getProxyFetch, passSignal)
    const prompt = buildMemoryCompactionPrompt(effectiveMemoryBytes(content))
    return { rewrite, first: judgeDraft(await rewrite(prompt, content, passSignal), content) }
  })
  const retry = async (judged: JudgedDraft, retriesLeft: number): Promise<string> => {
    if (judged.problem !== 'tooLong' || retriesLeft === 0) {
      return toProposal(judged)
    }
    const retryPrompt = buildMemoryCompactionRetryPrompt(effectiveMemoryBytes(judged.draft))
    const next = await withDeadline(abortSignal, timeoutMs, (passSignal) =>
      rewrite(retryPrompt, judged.draft, passSignal),
    )
    return retry(judgeDraft(next, content), retriesLeft - 1)
  }
  return retry(first, maxRetryPasses)
}
