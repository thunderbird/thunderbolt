/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { extractReasoningMiddleware, generateText, wrapLanguageModel } from 'ai'
import { resolvePiModel } from '@/acp/built-in-adapter'
import { createModel } from '@/ai/fetch'
import type { Model, ModelProfile } from '@/types'
import type { FetchFn } from '@/lib/proxy-fetch'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { validateSavedMemoryContent } from './context'
import { memoryRewriteRules } from './instructions'
import { maxMemoryBytes, memoryByteLength } from './limits'

export const maxMemoryCompactionInputBytes = 24 * 1024
const systemPrompt = `Rewrite the user's personal memory document more concisely without changing its meaning. Return ONLY the complete revised document as plain text, preserving useful headings or line breaks. Do not wrap it in a code fence or add explanations. ${memoryRewriteRules} Aim for at most ${maxMemoryBytes} UTF-8 bytes. Preserving facts takes precedence: if lossless shortening is impossible, return the original document. The user will review the proposal before applying it.`
const maxOutputTokens = 8192
const incompleteRewrite = 'Memory rewrite did not finish. Please try again.'

/** Distinguish an already-concise document from a failed model request. */
export class MemoryNotShorterError extends Error {
  constructor() {
    super('The model could not make memory shorter')
    this.name = 'MemoryNotShorterError'
  }
}

/** Allow a bounded rewrite of imported overflow while keeping stored output smaller. */
export const canCompactMemories = (content: string): boolean =>
  content.trim().length > 0 && memoryByteLength(content) <= maxMemoryCompactionInputBytes

/** Bound model input separately so an oversized import can be shortened safely. */
export const validateMemoryCompactionInput = (content: string): void => {
  if (!canCompactMemories(content)) {
    throw new Error('Memory must contain text and fit within 24 KiB before compacting.')
  }
}

/** Check size and completion shape; semantic preservation still requires user review. */
export const parseMemoryCompaction = (text: string, before: string): string => {
  const replacement = text.trim()
  validateSavedMemoryContent(replacement)
  if (!replacement) {
    throw new Error('The model returned an empty memory document')
  }
  if (memoryByteLength(replacement) >= memoryByteLength(before)) {
    throw new MemoryNotShorterError()
  }
  return replacement
}

/** Ask the selected chat model for a shorter draft without giving it any tools. */
export const compactMemories = async ({
  content,
  model,
  profile,
  getProxyFetch,
  signal,
}: {
  content: string
  model: Model
  profile: ModelProfile | null
  getProxyFetch: () => FetchFn
  signal?: AbortSignal
}): Promise<string> => {
  validateMemoryCompactionInput(content)
  const abortSignal = AbortSignal.any([getIdentitySignal(), AbortSignal.timeout(90_000), ...(signal ? [signal] : [])])
  abortSignal.throwIfAborted()
  // The multi-megabyte agent runtime must remain behind its existing lazy boundary.
  const core = await import('@shared/agent-core')
  abortSignal.throwIfAborted()
  const resolved = await resolvePiModel(core, { selectedModel: model, getProxyFetch }, profile)
  abortSignal.throwIfAborted()
  if (!resolved) {
    const result = await generateText({
      model: wrapLanguageModel({
        model: await createModel(model, getProxyFetch),
        middleware: extractReasoningMiddleware({
          tagName: 'think',
          startWithReasoning: Boolean(model.startWithReasoning),
        }),
      }),
      system: systemPrompt,
      prompt: content,
      abortSignal,
      maxOutputTokens,
      maxRetries: 0,
    })
    abortSignal.throwIfAborted()
    const localStop =
      result.finishReason === 'other' && [undefined, 'end', 'eos_token'].includes(result.rawFinishReason)
    if (result.finishReason !== 'stop' && !localStop) {
      throw new Error(incompleteRewrite)
    }
    return parseMemoryCompaction(result.text, content)
  }
  const descriptor = resolved.descriptor
  const built =
    descriptor.kind === 'anthropic'
      ? core.buildAnthropicModel(descriptor)
      : descriptor.kind === 'confidential'
        ? core.buildConfidentialModel(descriptor)
        : core.buildOpenAiCompatModel(descriptor)
  const stream = built.models.streamSimple(
    built.model,
    {
      systemPrompt,
      messages: [{ role: 'user', content, timestamp: Date.now() }],
    },
    { signal: abortSignal, maxTokens: maxOutputTokens, reasoning: 'low', maxRetries: 0 },
  )
  const result = await stream.result()
  abortSignal.throwIfAborted()
  if (result.stopReason === 'error' || result.stopReason === 'aborted' || result.stopReason === 'length') {
    throw new Error(incompleteRewrite)
  }
  return parseMemoryCompaction(
    result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(''),
    content,
  )
}
