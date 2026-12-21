/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Translator: Pi {@link AgentHarness} run → AI SDK v5 UI message stream.
 *
 * This is the in-browser analogue of `src/acp/translators/acp-to-ai-sdk.ts`,
 * which does the same job for an ACP `session/update` stream. The output
 * `ReadableStream<Uint8Array>` matches what `createUIMessageStreamResponse`
 * produces — each chunk is a UTF-8 `data: <json>\n\n` line — so the app's chat
 * transport consumes it directly from a `Response.body`.
 *
 * Event mapping (Pi `AgentHarnessEvent` → AI SDK chunk):
 *   agent_start                         → start
 *   turn_start                          → start-step
 *   message_update (text_delta)         → text-start (once) → text-delta…
 *   message_update (thinking_delta)     → reasoning-start (once) → reasoning-delta…
 *   message_end                         → close any open text/reasoning part
 *   message_update (identified toolCall) → tool-input-start (once per call)
 *   tool_execution_start                → tool-input-available (start first if needed)
 *   tool_execution_end                  → tool-output-available | tool-output-error
 *   turn_end                            → message-metadata (usage)
 *   turn_end (stopReason === 'error')   → error (carrying message.errorMessage)
 *   turn_end                            → finish-step
 *   agent_end                           → finish
 *   agent_end (last reply cut off by the output limit before answering) → error, finish
 *
 * Reasoning boundaries are synthesized from deltas, not from Pi's explicit
 * `thinking_start`/`text_start` content events: reasoning opens on the first
 * `thinking_delta`. The first `text_delta` marks reasoning for closure on the
 * next event, allowing an immediately following tail with the same Pi content
 * index to join the original part. Duration stops at that transition, excluding
 * the wait for the next answer fragment. Explicit block ends are also honored.
 *
 * Durations are emitted as `message-metadata` `reasoningTime` entries keyed to
 * match `groupMessageParts`: reasoning by its 0-based ordinal (`reasoning-<n>`)
 * and tools by their `toolCallId`. The chat store deep-merges these chunks, so
 * one entry per part accumulates rather than overwrites.
 */

import type { LanguageModelV2Usage } from '@ai-sdk/provider'
import type { AgentEvent, AgentHarness, AgentHarnessEvent } from '@earendil-works/pi-agent-core'
import { fauxAssistantMessage, type AssistantMessage, type ToolCall, type Usage } from '@earendil-works/pi-ai'
import { isRecord } from '../lib/is-record.ts'
import { isCutOffBeforeAnswer } from './output-limit.ts'
import { stoppedReplyText } from './stopped-reply.ts'

const encoder = new TextEncoder()

/** Serialized like the app's chat errors so the UI shows its own copy for `kind`
 *  and offers Retry instead of retrying the whole turn (and its tools) by itself. */
const outputLimitErrorText = JSON.stringify({
  error: 'The model ran out of output tokens while reasoning, before it answered.',
  kind: 'output-limit',
  isRetryable: false,
})

/** The `assistantMessageEvent` carried by a Pi `message_update` event. */
type AssistantInnerEvent = Extract<AgentEvent, { type: 'message_update' }>['assistantMessageEvent']

/**
 * Minimal AI SDK v5 UI message stream chunk shapes this translator emits. Mirrors
 * `src/acp/types.ts` (which itself mirrors `ai`'s `UIMessageChunk`), declaring
 * only the variants we produce so an upstream change surfaces as a compile error.
 * Re-declared here because `shared/` must not depend on app (`@/`) code.
 */
export type AiSdkChunk =
  | { type: 'start'; messageId?: string }
  | { type: 'start-step' }
  | { type: 'text-start'; id: string }
  | { type: 'text-delta'; id: string; delta: string }
  | { type: 'text-end'; id: string }
  | { type: 'reasoning-start'; id: string }
  | { type: 'reasoning-delta'; id: string; delta: string }
  | { type: 'reasoning-end'; id: string }
  | {
      type: 'tool-input-start'
      toolCallId: string
      toolName: string
      title?: string
      toolMetadata: { piInputHeader: true }
    }
  | { type: 'tool-input-available'; toolCallId: string; toolName: string; input: unknown; title?: string }
  | {
      type: 'tool-input-error'
      toolCallId: string
      toolName: string
      input: unknown
      errorText: string
      toolMetadata: { interrupted: true }
    }
  | { type: 'tool-output-available'; toolCallId: string; output: unknown }
  | { type: 'tool-output-error'; toolCallId: string; errorText: string }
  | { type: 'message-metadata'; messageMetadata: Record<string, unknown> }
  | { type: 'finish-step' }
  | { type: 'finish' }
  | { type: 'error'; errorText: string }

/** Open reasoning part: its stream `id`, the `reasoningTime` key the UI expects,
 *  and the start timestamp used to compute its duration. */
type ReasoningPart = { id: string; contentIndex: number; durationKey: string; startedAt: number; endedAt?: number }

const encodeChunk = (chunk: AiSdkChunk): Uint8Array => encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)
const encodeDone = (): Uint8Array => encoder.encode('data: [DONE]\n\n')

/** Narrows an unknown tool-result content block to one carrying text. */
const isTextContent = (block: unknown): block is { text: string } =>
  typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string'

/**
 * Derives a human error message from a Pi tool result by concatenating its text
 * content blocks, falling back to compact JSON when none are present.
 *
 * @param result - the `AgentToolResult` from a `tool_execution_end` event
 * @returns the joined error text (never empty)
 */
const toolErrorText = (result: unknown): string => {
  if (typeof result === 'object' && result !== null) {
    const content = (result as { content?: unknown }).content
    if (Array.isArray(content)) {
      const text = content
        .filter(isTextContent)
        .map((block) => block.text)
        .join('')
        .trim()
      if (text.length > 0) {
        return text
      }
    }
  }
  return JSON.stringify(result ?? {})
}

/**
 * Maps Pi usage to the AI SDK `LanguageModelV2Usage` shape the app persists.
 * `inputTokens` is the full prompt (uncached + cache write + cache read), so
 * `totalTokens` matches what the context-usage indicator reads as the thread's
 * consumed context; `cachedInputTokens` carries the cache-read subset.
 */
export const toAiSdkUsage = (usage: Usage): LanguageModelV2Usage => ({
  inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
  outputTokens: usage.output,
  totalTokens: usage.totalTokens,
  cachedInputTokens: usage.cacheRead,
  ...(usage.reasoning !== undefined && { reasoningTokens: usage.reasoning }),
})

/** Narrows a turn's terminal message to an assistant message carrying usage. */
const hasUsage = (message: unknown): message is AssistantMessage =>
  typeof message === 'object' && message !== null && 'usage' in message

/** Stateful per-run translator. `handle` ingests harness events; `finish`
 *  guarantees a well-formed terminal sequence even when the run never reaches
 *  `agent_end` (e.g. the harness rejects before the loop starts). */
type PiTranslator = {
  /** Translate one harness event into zero or more emitted chunks. */
  handle: (event: AgentHarnessEvent) => void
  /** Close any open parts and emit the terminal `finish`. With `errorText`,
   *  an `error` chunk is emitted first. Idempotent once the stream has finished. */
  finish: (errorText?: string) => void
  /** Whether the run has opened an assistant message (emitted `start`). */
  hasStarted: () => boolean
}

export type PiStreamMetadata = {
  /** Metadata emitted once when the assistant message starts. */
  readonly initial?: Record<string, unknown>
  /** Metadata for one invoked tool, such as MCP ownership. */
  readonly toolCall?: (toolName: string) => Record<string, unknown> | undefined
  /** Latest metadata snapshot after tool work/turn settlement. */
  readonly settled?: () => Record<string, unknown> | undefined
}

/**
 * Builds a stateful translator that writes AI SDK chunks into `emit`. Splitting
 * state from sinking lets the stream wrapper enqueue into a controller while a
 * test could collect into an array.
 *
 * @param emit - sink invoked once per produced chunk
 * @returns the translator's `handle`/`finish` surface
 */
const createPiTranslator = (
  emit: (chunk: AiSdkChunk) => void,
  metadata: PiStreamMetadata,
  now: () => number,
): PiTranslator => {
  let started = false
  let initialMetadataEmitted = false
  let stepOpen = false
  let finished = false
  let reasoning: ReasoningPart | null = null
  let text: { id: string; contentIndex: number } | null = null
  // Run-global ordinals: part ids must be unique across the whole run, and the
  // reasoning ordinal must match `groupMessageParts`' per-message counter.
  let reasoningOrdinal = 0
  let textOrdinal = 0
  let cutOffBeforeAnswer = false
  const pendingInputs = new Map<string, ToolCall>()
  const toolStartTimes = new Map<string, number>()

  const emitMetadata = (messageMetadata: Record<string, unknown> | undefined): void => {
    if (messageMetadata && Object.keys(messageMetadata).length > 0) {
      emit({ type: 'message-metadata', messageMetadata })
    }
  }

  const emitInitialMetadata = (): void => {
    if (initialMetadataEmitted) {
      return
    }
    emitMetadata(metadata.initial)
    initialMetadataEmitted = true
  }

  const emitDuration = (key: string, elapsedMs: number): void => {
    emit({ type: 'message-metadata', messageMetadata: { reasoningTime: { [key]: elapsedMs } } })
  }

  const closeReasoning = (): void => {
    if (!reasoning) {
      return
    }
    emit({ type: 'reasoning-end', id: reasoning.id })
    emitDuration(reasoning.durationKey, (reasoning.endedAt ?? now()) - reasoning.startedAt)
    reasoning = null
  }

  const closeText = (): void => {
    if (!text) {
      return
    }
    emit({ type: 'text-end', id: text.id })
    text = null
  }

  const closeOpenParts = (): void => {
    closeReasoning()
    closeText()
  }

  const ensureReasoningOpen = (contentIndex: number): string => {
    if (reasoning?.contentIndex === contentIndex) {
      return reasoning.id
    }
    closeReasoning()
    closeText()
    const ordinal = reasoningOrdinal++
    reasoning = { id: `pi-reasoning-${ordinal}`, contentIndex, durationKey: `reasoning-${ordinal}`, startedAt: now() }
    emit({ type: 'reasoning-start', id: reasoning.id })
    return reasoning.id
  }

  const ensureTextOpen = (contentIndex: number): string => {
    if (text?.contentIndex === contentIndex) {
      return text.id
    }
    closeText()
    text = { id: `pi-text-${textOrdinal++}`, contentIndex }
    emit({ type: 'text-start', id: text.id })
    return text.id
  }

  const startToolInput = (toolCallId: string, toolName: string): void => {
    emit({ type: 'tool-input-start', toolCallId, toolName, title: toolName, toolMetadata: { piInputHeader: true } })
  }

  const settleInterruptedTools = (errorText = 'AbortError'): void => {
    for (const [toolCallId, call] of pendingInputs) {
      // Legacy provider replay requires an object even if Pi never parsed any arguments.
      const args = call.arguments
      const input = isRecord(args) ? args : {}
      emit({
        type: 'tool-input-error',
        toolCallId,
        toolName: call.name,
        input,
        errorText,
        toolMetadata: { interrupted: true },
      })
    }
    pendingInputs.clear()
    for (const toolCallId of toolStartTimes.keys()) {
      emit({ type: 'tool-output-error', toolCallId, errorText })
    }
    toolStartTimes.clear()
  }

  const handleInner = (inner: AssistantInnerEvent): void => {
    const isReasoningTail = inner.type === 'thinking_delta' && inner.contentIndex === reasoning?.contentIndex
    if (reasoning?.endedAt !== undefined && !isReasoningTail) {
      closeReasoning()
    }
    if (inner.type === 'toolcall_start' || inner.type === 'toolcall_delta' || inner.type === 'toolcall_end') {
      const call = inner.partial.content[inner.contentIndex]
      if (call?.type === 'toolCall' && call.id && call.name) {
        if (!pendingInputs.has(call.id)) {
          startToolInput(call.id, call.name)
        }
        pendingInputs.set(call.id, call)
      }
      return
    }
    if (inner.type === 'thinking_delta') {
      emit({ type: 'reasoning-delta', id: ensureReasoningOpen(inner.contentIndex), delta: inner.delta })
      if (reasoning?.endedAt !== undefined) {
        reasoning.endedAt = now()
      }
      return
    }
    if (inner.type === 'text_delta') {
      if (reasoning) {
        reasoning.endedAt = now()
      }
      emit({ type: 'text-delta', id: ensureTextOpen(inner.contentIndex), delta: inner.delta })
      return
    }
    if (inner.type === 'thinking_end' && inner.contentIndex === reasoning?.contentIndex) {
      closeReasoning()
    }
    if (inner.type === 'text_end' && inner.contentIndex === text?.contentIndex) {
      closeText()
    }
  }

  // Terminal sequence shared by `agent_end`, normal settlement, and the
  // reject/abort backstop. Guarded by `finished` so it runs exactly once.
  const finish = (errorText?: string): void => {
    if (finished) {
      return
    }
    if (!started) {
      emit({ type: 'start' })
      started = true
    }
    emitInitialMetadata()
    closeOpenParts()
    settleInterruptedTools(errorText)
    emitMetadata(metadata.settled?.())
    if (errorText !== undefined) {
      emit({ type: 'error', errorText })
    }
    if (stepOpen) {
      emit({ type: 'finish-step' })
      stepOpen = false
    }
    emit({ type: 'finish' })
    finished = true
  }

  const handle = (event: AgentHarnessEvent): void => {
    if (event.type !== 'message_update' && reasoning?.endedAt !== undefined) {
      closeReasoning()
    }
    switch (event.type) {
      case 'agent_start': {
        if (!started) {
          emit({ type: 'start' })
          started = true
        }
        emitInitialMetadata()
        return
      }
      case 'turn_start': {
        emit({ type: 'start-step' })
        stepOpen = true
        return
      }
      case 'message_update': {
        handleInner(event.assistantMessageEvent)
        return
      }
      case 'message_end': {
        closeOpenParts()
        return
      }
      case 'tool_execution_start': {
        toolStartTimes.set(event.toolCallId, now())
        const input: unknown = event.args ?? {}
        if (!pendingInputs.delete(event.toolCallId)) {
          startToolInput(event.toolCallId, event.toolName)
        }
        emit({
          type: 'tool-input-available',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          input,
          title: event.toolName,
        })
        emitMetadata(metadata.toolCall?.(event.toolName))
        return
      }
      case 'tool_execution_end': {
        if (event.isError) {
          emit({ type: 'tool-output-error', toolCallId: event.toolCallId, errorText: toolErrorText(event.result) })
        } else {
          emit({ type: 'tool-output-available', toolCallId: event.toolCallId, output: event.result as unknown })
        }
        const startedAt = toolStartTimes.get(event.toolCallId)
        if (startedAt !== undefined) {
          toolStartTimes.delete(event.toolCallId)
          emitDuration(event.toolCallId, now() - startedAt)
        }
        return
      }
      case 'turn_end': {
        closeOpenParts()
        const { message } = event
        settleInterruptedTools(message.role === 'assistant' ? message.errorMessage : undefined)
        if (hasUsage(message)) {
          emitMetadata({ usage: toAiSdkUsage(message.usage) })
        }
        emitMetadata(metadata.settled?.())
        if ('stopReason' in message && message.stopReason === 'error') {
          emit({ type: 'error', errorText: message.errorMessage ?? 'the request failed' })
        }
        // Judged at agent_end: the harness may still continue past this turn once.
        cutOffBeforeAnswer = isCutOffBeforeAnswer(message)
        if (stepOpen) {
          emit({ type: 'finish-step' })
          stepOpen = false
        }
        return
      }
      case 'agent_end': {
        finish(cutOffBeforeAnswer ? outputLimitErrorText : undefined)
        return
      }
      // Every other harness event (queue_update, tool_call/tool_result hooks,
      // model/tools/resources updates, etc.) is irrelevant to the UI stream.
      default:
        return
    }
  }

  return { handle, finish, hasStarted: () => started }
}

/**
 * Abort the run and keep the stopped reply in the session as a finished answer.
 * Pi records it with `stopReason: 'aborted'`, and pi-ai drops those messages
 * from the next request. The prompt would then look unanswered, and the model
 * would write the stopped reply again before answering the next message.
 *
 * The append happens inside the run (Pi queues it until the turn ends), so the
 * session holds it before the harness goes idle and accepts the next prompt.
 */
const abortAndKeepStoppedReply = (harness: Pick<AgentHarness, 'subscribe' | 'abort' | 'appendMessage'>): void => {
  const unsubscribe = harness.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'aborted') {
      return harness.appendMessage(fauxAssistantMessage(stoppedReplyText(event.message)))
    }
  })
  void harness
    .abort()
    .catch(() => {})
    .finally(unsubscribe)
}

/**
 * Subscribes to a Pi {@link AgentHarness} run and produces the AI SDK UI message
 * stream the app's chat transport expects. The harness's own lifecycle events
 * drive every chunk; `runPrompt` only *initiates* the run (and its settlement is
 * the backstop that closes the stream), so the caller stays free to start the
 * run however it likes — a plain prompt, a skill, or a template invocation:
 *
 * ```ts
 * new Response(
 *   piHarnessToUiMessageStream(harness, async () => {
 *     await harness.prompt(text)
 *     await harness.waitForIdle()
 *   }),
 *   { headers: { 'Content-Type': 'text/event-stream' } },
 * )
 * ```
 *
 * The stream is purely streaming — chunks are enqueued as events arrive, never
 * buffered for the whole run. Cancelling the consumer aborts the harness and
 * unsubscribes; so does aborting `signal`, which is how Stop reaches the run.
 *
 * @param harness - the harness whose run should be streamed
 * @param runPrompt - thunk that starts the run and resolves once it settles
 * @param metadata - initial, tool, and settled message metadata
 * @param signal - the request's abort signal; aborting it stops the run (Stop)
 * @param now - millisecond clock used for reasoning and tool durations
 * @returns a `ReadableStream` of SSE-encoded AI SDK chunks for the `Response` body
 */
export const piHarnessToUiMessageStream = (
  harness: Pick<AgentHarness, 'subscribe' | 'abort' | 'appendMessage'>,
  runPrompt: () => Promise<unknown>,
  metadata: PiStreamMetadata = {},
  signal?: AbortSignal,
  now: () => number = Date.now,
): ReadableStream<Uint8Array> => {
  let unsubscribe: (() => void) | null = null
  let detachSignal: (() => void) | null = null
  let closed = false

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const translator = createPiTranslator(
        (chunk) => {
          if (!closed) {
            controller.enqueue(encodeChunk(chunk))
          }
        },
        metadata,
        now,
      )
      unsubscribe = harness.subscribe((event) => translator.handle(event))

      /** Drop both subscriptions so no further event or abort reaches a closed stream. */
      const detach = (): void => {
        detachSignal?.()
        detachSignal = null
        unsubscribe?.()
        unsubscribe = null
      }

      const close = (): void => {
        closed = true
        controller.enqueue(encodeDone())
        controller.close()
      }

      const finalize = (errorText?: string): void => {
        if (closed) {
          return
        }
        // Unsubscribe first so no further harness event races the terminal
        // sequence, let `finish` emit its chunks while the gate is still open,
        // and only then close the gate against any straggler from `cancel`.
        detach()
        translator.finish(errorText)
        close()
      }

      /**
       * Stop. The AI SDK only aborts the signal — it never cancels the response
       * body — so without this the harness keeps looping (more model calls, more
       * tool executions) long after the user pressed the button.
       *
       * The stream closes immediately rather than awaiting the teardown:
       * `harness.abort()` awaits `waitForIdle()`, so awaiting it here would hang
       * Stop behind any tool that doesn't honor the run's signal.
       */
      const onAbort = (): void => {
        if (!closed) {
          // Nothing has been emitted yet, so there is no assistant message to
          // settle. Closing silently leaves none behind — a synthetic
          // start/finish pair would read as an empty turn, and the chat
          // auto-retries those, restarting the turn the user just cancelled.
          if (translator.hasStarted()) {
            finalize()
          } else {
            detach()
            close()
          }
        }
        abortAndKeepStoppedReply(harness)
      }

      if (signal?.aborted) {
        // Stopped while the harness was still being built: close without ever
        // starting the run.
        detach()
        close()
        return
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
        detachSignal = () => signal.removeEventListener('abort', onAbort)
      }

      // Drive the run off this start callback. A failed turn resolves with a
      // `stopReason: 'error'` message (surfaced via `turn_end`), so a rejection
      // here is an exceptional harness failure — surface it as a terminal error.
      void (async () => {
        try {
          await runPrompt()
          finalize()
        } catch (error) {
          finalize(error instanceof Error ? error.message : String(error))
        }
      })()
    },
    cancel() {
      closed = true
      detachSignal?.()
      detachSignal = null
      unsubscribe?.()
      unsubscribe = null
      abortAndKeepStoppedReply(harness)
    },
  })
}
