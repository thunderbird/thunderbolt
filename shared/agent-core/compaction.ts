/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  generateSummary,
  CompactionError,
  DEFAULT_COMPACTION_SETTINGS,
  estimateContextTokens,
  estimateTokens,
  prepareCompaction,
  toError,
  type AgentHarness,
  type AgentTool,
  type AgentMessage,
  type BranchSummaryDetails,
  type Session,
} from '@earendil-works/pi-agent-core'
import { ContextWindowTooSmallError, NothingToCompactError } from './compaction-errors.ts'

/** Persisted with an app message, whose position supplies the transcript boundary. */
export type CompactionCheckpoint = {
  version: 1
  summary: string
  tokensBefore: number
  contextTokens: number
  retainedTail: AgentMessage[]
  /** Structured inventory survives subsequent summaries without relying on model output. */
  files?: BranchSummaryDetails
}

export type CompactionStatus = 'idle' | 'compacting' | 'compacted'

/** One step of a compaction that requested a summary: it starts, then completes, is cancelled or fails. */
export type CompactionEvent =
  | { readonly status: 'compacting' }
  | { readonly status: 'compacted'; readonly checkpoint: CompactionCheckpoint }
  | { readonly status: 'cancelled' }
  | {
      readonly status: 'failed'
      readonly error: Error
      /**
       * True when the error also rejects the operation, so its caller reports it. False when an automatic
       * compaction absorbed a summary outage and the request goes ahead with the current context.
       */
      readonly rethrown: boolean
    }

/** The status a progress indicator shows for an event: a cancelled or failed compaction is back to `idle`. */
export const toCompactionStatus = (event: CompactionEvent): CompactionStatus =>
  event.status === 'compacting' || event.status === 'compacted' ? event.status : 'idle'

export { ContextWindowTooSmallError, NothingToCompactError }

export type CompactionRequest = {
  signal?: AbortSignal
  instructions?: string
  overheadTokens?: number
  /** Reported once a summary is requested, then once more with how it ended. */
  onStatus?: (event: CompactionEvent) => void
  /** Apply the caller's context policy before any history enters a durable summary. */
  transformMessage?: (message: AgentMessage) => AgentMessage
}

export type HarnessCompaction = {
  readonly revision: number
  compact: (request?: CompactionRequest) => Promise<CompactionCheckpoint>
  prepareRequest: (messages: AgentMessage[], request: CompactionRequest) => Promise<AgentMessage[]>
  checkpoint: () => Promise<CompactionCheckpoint | undefined>
  /** Estimated tokens the next request sends, adding `overheadTokens` until the provider reports usage. */
  contextTokens: (overheadTokens: number) => Promise<number>
  abort: () => void
}

/** Abort `harness`'s run without waiting for it, logging a failure rather than dropping it. */
const abortInBackground = async (harness: AgentHarness): Promise<void> => {
  try {
    await harness.abort()
  } catch (error) {
    console.warn('Could not abort the run after compaction was cancelled', error)
  }
}

/**
 * Compact before every model request on `harness`, including each tool step of
 * a long turn, so the context is summarized before it can overflow the window.
 * `request` is read per model request, so a caller can hand over the signal of
 * whichever operation is running. Returns the unsubscribe.
 */
export const compactBeforeEachRequest = (
  harness: AgentHarness,
  compaction: HarnessCompaction,
  request: () => CompactionRequest,
): (() => void) =>
  harness.on('context', async ({ messages }) => {
    const current = request()
    // An abort that lands before Pi creates its run controller is a no-op in
    // Pi, so the run would record this hook's cancellation as an error. Abort
    // the run now that it exists; awaiting would wait for this very run.
    if (current.signal?.aborted) {
      void abortInBackground(harness)
    }
    const prepared = await compaction.prepareRequest(messages, current)
    return { messages: current.transformMessage ? prepared.map(current.transformMessage) : prepared }
  })

/**
 * Estimate the tokens a request spends on the system prompt and tool schemas,
 * which compaction counts as `overheadTokens` until the provider reports real
 * usage and can never summarize away. Divides by 3, not the 4 Pi's
 * `estimateTokens` uses for prose: prompts and JSON schemas tokenize denser, and
 * overestimating only compacts a little early, where underestimating overflows.
 */
export const estimatePromptOverhead = (
  systemPrompt: string,
  tools: readonly Pick<AgentTool, 'name' | 'description' | 'parameters'>[],
): number => {
  const schemas = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  return Math.ceil((systemPrompt.length + JSON.stringify(schemas).length) / 3)
}

/**
 * The margin Pi's `clampMaxTokensToContext` keeps free when it sizes a reply's
 * `max_tokens` (pi-ai's `CONTEXT_SAFETY_TOKENS`, which it does not export).
 */
const piContextSafetyTokens = 4096

/** Room for the summary itself: 20% of the window, capped by Pi's default reserve. */
const summaryReserveTokens = (contextWindow: number): number =>
  Math.max(1, Math.min(DEFAULT_COMPACTION_SETTINGS.reserveTokens, Math.floor(contextWindow * 0.2)))

/**
 * Compact at 80% of the window, or sooner when the window is small. Pi clamps a
 * reply to what is left after the prompt and its safety margin, so in a 16K
 * window an 80% context would leave the model a single output token.
 */
const compactionThreshold = (contextWindow: number): number =>
  Math.min(contextWindow * 0.8, contextWindow - piContextSafetyTokens - summaryReserveTokens(contextWindow))

/**
 * The smallest context window to accept for a model that reports none of its own.
 * Below it, Pi's reply margin and the summary reserve pull the threshold down
 * until a coding agent's system prompt and tools nearly fill it on their own: an
 * 8K window compacts from about 2.5K tokens, so the summary and the retained
 * tail could not fit under the threshold once added to that overhead.
 */
export const minContextWindow = 16_384

/** Target 10% of a model's window, capped by Pi's normal retention budget. */
const recentContextBudget = (contextWindow: number): number =>
  Math.min(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, Math.floor(contextWindow * 0.1))

/**
 * The smallest reply budget a backoff may leave the model. Waiting longer would let
 * Pi clamp `max_tokens` until a tool call or answer no longer fits.
 */
const minimumReplyTokens = 256

/** The largest context that still leaves Pi {@link minimumReplyTokens} for the reply. */
const replyLimit = (contextWindow: number): number => contextWindow - piContextSafetyTokens - minimumReplyTokens

/** Pi's structured summary typically runs 500–1,000 tokens. */
const typicalSummaryTokens = 1_000

/**
 * Whether a summary and the retained tail fit under the compaction threshold
 * beside the system prompt and tool schemas. Without that room no compaction can
 * bring the context under the threshold, so every request would pay for a summary
 * while Pi shrinks the replies until the model can no longer answer.
 */
const leavesRoomForHistory = (contextWindow: number, overheadTokens: number): boolean =>
  compactionThreshold(contextWindow) - overheadTokens >= typicalSummaryTokens + recentContextBudget(contextWindow)

/**
 * The smallest window, rounded up to a multiple of 1,024, that leaves room for a
 * summary and the retained tail after `overheadTokens`. The room grows with the
 * window, so a binary search finds it.
 */
export const minimumContextWindowFor = (overheadTokens: number): number => {
  const search = (low: number, high: number): number => {
    if (low >= high) {
      return low
    }
    const middle = Math.floor((low + high) / 2)
    return leavesRoomForHistory(middle, overheadTokens) ? search(low, middle) : search(middle + 1, high)
  }
  return Math.ceil(search(minContextWindow, 2 ** 30) / 1024) * 1024
}

/** Fail when a summary is needed but the prompt and tools leave no room for one and the recent tail. */
const assertRoomForHistory = (contextWindow: number, overheadTokens: number): void => {
  if (leavesRoomForHistory(contextWindow, overheadTokens)) {
    return
  }
  throw new ContextWindowTooSmallError(contextWindow, overheadTokens, minimumContextWindowFor(overheadTokens))
}

/** Shown to the model in place of a tool result cleared from the context. */
const clearedToolOutput = '[Old tool output cleared to save context. Call the tool again if you need it.]'

/** A tool result's model-facing copy with its output replaced by the cleared placeholder. */
const clearToolResult = (message: AgentMessage): AgentMessage =>
  message.role === 'toolResult'
    ? { ...message, details: undefined, content: [{ type: 'text', text: clearedToolOutput }] }
    : message

/** `messages` with the tool results in `toolCallIds` cleared. The session keeps the full output. */
const withClearedToolResults = (messages: AgentMessage[], toolCallIds: ReadonlySet<string>): AgentMessage[] =>
  toolCallIds.size === 0
    ? messages
    : messages.map((message) =>
        message.role === 'toolResult' && toolCallIds.has(message.toolCallId) ? clearToolResult(message) : message,
      )

/**
 * Tool results older than the newest `keepTokens` of `messages` that clearing
 * would shrink. Recent results stay: the model is most likely still using them.
 */
const staleToolResults = (
  messages: readonly AgentMessage[],
  keepTokens: number,
): { message: AgentMessage & { role: 'toolResult' }; freedTokens: number }[] => {
  const stale: { message: AgentMessage & { role: 'toolResult' }; freedTokens: number }[] = []
  messages.reduceRight((recentTokens, message) => {
    if (recentTokens >= keepTokens && message.role === 'toolResult') {
      const freedTokens = estimateTokens(message) - estimateTokens(clearToolResult(message))
      if (freedTokens > 0) {
        stale.push({ message, freedTokens })
      }
    }
    return recentTokens + estimateTokens(message)
  }, 0)
  return stale
}

/**
 * How far the context must grow before automatic compaction tries again after an
 * absorbed summary failure: 5% of the window. After a compaction that succeeded it
 * also waits for {@link minimumSummarizedTokens} of new history, whichever is
 * more. Without a wait, every tool step of a long turn would pay for another summary.
 */
const compactionRetryGrowth = (contextWindow: number): number => Math.floor(contextWindow * 0.05)

/**
 * A context size to wait for before compacting again. Valid only for the window it
 * was computed in, and only while the conversation keeps growing from the history it
 * was computed at: history shrinks only when the conversation is cleared or replaced.
 */
type CompactionRetry = {
  readonly atTokens: number
  readonly contextWindow: number
  readonly historyTokens: number
}

/**
 * Where automatic compaction tries again after an attempt that left `tokens` in
 * context: `growth` further, but no further than Pi's reply budget allows, since it
 * sizes replies to what is left of the window after its safety margin.
 */
const compactionRetryAt = (
  tokens: number,
  history: number,
  contextWindow: number,
  growth: number,
): CompactionRetry => ({
  atTokens: Math.min(tokens + growth, replyLimit(contextWindow)),
  contextWindow,
  historyTokens: history,
})

/**
 * Pi's structured summary runs to roughly 500–1,000 tokens however little it
 * covers, so summarizing less history than this saves little or grows the context.
 * A manual compaction needs this much history. An automatic one summarizes no less
 * unless the request would no longer fit, and waits for this much new history after the last.
 */
const minimumSummarizedTokens = 2_000

/** The wait after a compaction that left `contextTokens` in context and `history` in messages. */
const retryAfterCompaction = (contextTokens: number, history: number, contextWindow: number): CompactionRetry =>
  compactionRetryAt(
    contextTokens,
    history,
    contextWindow,
    Math.max(compactionRetryGrowth(contextWindow), minimumSummarizedTokens),
  )

/** Message tokens alone: prompt and tool overhead is the same before and after a compaction. */
const historyTokens = (messages: readonly AgentMessage[]): number =>
  messages.reduce((total, message) => total + estimateTokens(message), 0)

/** Old provider usage describes the pre-compaction prompt, not the retained tail. */
const withoutUsage = (message: AgentMessage): AgentMessage =>
  message.role === 'assistant'
    ? {
        ...message,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      }
    : message

/** Persist model-facing content, excluding image binaries and raw tool details used only by the live UI. */
const toSavedContextMessage = (message: AgentMessage): AgentMessage => {
  if (message.role !== 'user' && message.role !== 'toolResult' && message.role !== 'custom') {
    return message
  }
  if (typeof message.content === 'string') {
    return message
  }
  return {
    ...message,
    ...(message.role === 'toolResult' ? { details: undefined } : {}),
    content: message.content.map((part) =>
      part.type === 'image' ? { type: 'text', text: '[Image omitted from saved context]' } : part,
    ),
  }
}

/** Include the whole manual fallback range, which Pi's retained-tail cut does not summarize. */
const includeFileOperations = (
  messages: AgentMessage[],
  fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> },
): void => {
  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue
    }
    for (const block of message.content) {
      if (block.type !== 'toolCall' || typeof block.arguments.path !== 'string') {
        continue
      }
      if (block.name === 'read') {
        fileOps.read.add(block.arguments.path)
      }
      if (block.name === 'write') {
        fileOps.written.add(block.arguments.path)
      }
      if (block.name === 'edit') {
        fileOps.edited.add(block.arguments.path)
      }
    }
  }
}

/** Preserve Pi's exact file inventory separately from the model-generated summary. */
const savedFileOperations = (fileOps: {
  read: Set<string>
  written: Set<string>
  edited: Set<string>
}): BranchSummaryDetails => {
  const modified = new Set([...fileOps.written, ...fileOps.edited])
  return {
    readFiles: [...fileOps.read].filter((path) => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
  }
}

/** Render the deterministic inventory appended after validating the model's summary. */
const fileOperationsSummary = (files: BranchSummaryDetails): string =>
  (
    [
      ['read-files', files.readFiles],
      ['modified-files', files.modifiedFiles],
    ] as const
  )
    .filter(([, paths]) => paths.length > 0)
    .map(([tag, paths]) => `<${tag}>\n${paths.join('\n')}\n</${tag}>`)
    .join('\n\n')

/** Restore Pi's summary entry and real message entries so subsequent compactions can retain them. */
export const restoreCompaction = async (
  session: Session,
  checkpoint: Pick<CompactionCheckpoint, 'summary' | 'tokensBefore' | 'retainedTail' | 'files'>,
): Promise<void> => {
  await session.appendCompaction(
    checkpoint.summary,
    undefined,
    checkpoint.tokensBefore,
    checkpoint.files,
    false,
    undefined,
    [],
  )
  for (const message of checkpoint.retainedTail) {
    await session.appendMessage(message)
  }
}

/**
 * Pi owns cutting, tool-pair preservation and summarization. The app owns the
 * 80% policy, cancellation and durable checkpoints. Using Pi's exported helpers
 * allows cancellation and model-sized retention; AgentHarness.compact in 0.82.1
 * hardcodes its settings and doesn't pass an abort signal to the summary request.
 */
export const createHarnessCompaction = (
  harness: AgentHarness,
  session: Session,
  restored?: CompactionCheckpoint,
): HarnessCompaction => {
  const restoredWindow = harness.getModel().contextWindow
  const state = {
    summary: restored?.summary,
    files: restored?.files,
    tokensBefore: restored?.tokensBefore ?? 0,
    controller: null as AbortController | null,
    overheadTokens: 0,
    /** The overhead the last request carried, which the newest provider usage already includes; null until one ran. */
    requestOverheadTokens: null as number | null,
    revision: 0,
    /**
     * The context size at which automatic compaction tries again: set after an
     * absorbed summary failure or a compaction. It records its window, because
     * switching to a smaller model makes it meaningless. A restored checkpoint
     * starts the same wait, so rebuilding the harness after a compaction does not
     * let the next request summarize again.
     */
    retry:
      restored && restoredWindow > 0
        ? retryAfterCompaction(restored.contextTokens, historyTokens(restored.retainedTail), restoredWindow)
        : null,
    /** Tool results cleared from every request, by tool call id. Cleared ones stay cleared so the prompt stays stable. */
    clearedToolResults: new Set<string>(),
  }

  /**
   * Estimate the next request's tokens. Once the provider has reported usage, that
   * count already includes the system prompt and tool schemas as that request sent
   * them, so `overheadTokens` is added whole while every message is a local
   * estimate, and afterwards only for the amount the prompt has grown since.
   */
  const estimateContext = (messages: AgentMessage[], overheadTokens: number): number => {
    const estimate = estimateContextTokens(messages)
    if (estimate.lastUsageIndex === null) {
      return estimate.tokens + overheadTokens
    }
    const grown = state.requestOverheadTokens === null ? 0 : Math.max(0, overheadTokens - state.requestOverheadTokens)
    return estimate.tokens + grown
  }

  const buildCheckpoint = async (summary: string): Promise<CompactionCheckpoint> => {
    const { messages } = await session.buildContext()
    const retainedTail = messages.filter((message) => message.role !== 'compactionSummary').map(toSavedContextMessage)
    return {
      version: 1,
      summary,
      files: state.files,
      tokensBefore: state.tokensBefore,
      contextTokens: estimateContext(messages, state.overheadTokens),
      retainedTail,
    }
  }

  const checkpoint = async (): Promise<CompactionCheckpoint | undefined> =>
    state.summary === undefined ? undefined : buildCheckpoint(state.summary)

  /**
   * Compact now, or for an `automatic` compaction only when it is worth a summary.
   * `absorbs` says whether the caller will swallow a failure rather than rethrow
   * it, so the `failed` event can say which. `required` means the request no
   * longer fits, so even a small summary is better than none.
   */
  const run = async (
    request: CompactionRequest = {},
    automatic?: { absorbs: (error: unknown) => boolean; required: boolean },
  ): Promise<CompactionCheckpoint | undefined> => {
    const manual = !automatic
    if (state.controller) {
      throw new Error('Context compaction is already running')
    }
    request.signal?.throwIfAborted()
    const controller = new AbortController()
    state.controller = controller
    state.overheadTokens = request.overheadTokens ?? state.overheadTokens
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal
    // Status is reported only once a summary is requested, so an error thrown
    // before then (e.g. "Nothing to compact") reports nothing.
    let started = false
    let completed: CompactionCheckpoint
    try {
      const model = harness.getModel()
      const settings = {
        ...DEFAULT_COMPACTION_SETTINGS,
        reserveTokens: summaryReserveTokens(model.contextWindow),
        keepRecentTokens: recentContextBudget(model.contextWindow),
      }
      const branch = await session.getBranch()
      const prepared = prepareCompaction(branch, settings)
      if (!prepared.ok) {
        throw prepared.error
      }
      if (!prepared.value) {
        if (!manual) {
          return checkpoint()
        }
        throw new NothingToCompactError()
      }
      // Pi includes the message that crosses the retention budget. A single
      // large old message can therefore retain the whole history; try its
      // smallest safe tail before falling back to summarizing the whole turn.
      const cut =
        !manual && !prepared.value.messagesToSummarize.length && !prepared.value.turnPrefixMessages.length
          ? prepareCompaction(branch, { ...settings, keepRecentTokens: 0 })
          : prepared
      if (!cut.ok) {
        throw cut.error
      }
      const selected = cut.value ?? prepared.value
      const hasSummaryInput = selected.messagesToSummarize.length || selected.turnPrefixMessages.length
      const contextMessages = (await session.buildContext()).messages
      // Count what the request would have sent the same way `contextTokens` counts
      // the result. Pi's own figure skips prompt overhead without provider usage.
      const tokensBefore = estimateContext(contextMessages, state.overheadTokens)
      const activeMessages = contextMessages.filter((message) => message.role !== 'compactionSummary')
      // A fresh prompt has no older history to summarize. Leave the current
      // request intact; the caller checks whether it fits the model window.
      if (!manual && !hasSummaryInput && activeMessages.length <= 1) {
        return checkpoint()
      }
      if (manual && historyTokens(activeMessages) < minimumSummarizedTokens) {
        throw new NothingToCompactError()
      }
      // Summarize the cut in one request, including any split-turn prefix. Pi's
      // separate prefix request loses custom instructions and previous summaries,
      // and its separator can disguise an empty model response as a valid summary.
      // A short manual conversation can fit entirely in the retention budget;
      // summarize all of it rather than sending an empty summary request.
      const summaryMessages = hasSummaryInput
        ? [...selected.messagesToSummarize, ...selected.turnPrefixMessages]
        : activeMessages
      // Summarizing a little history frees little room, and the cleared tool results
      // in it already free nothing more. Wait for more unless the request must shrink.
      if (
        automatic &&
        !automatic.required &&
        historyTokens(withClearedToolResults(summaryMessages, state.clearedToolResults)) < minimumSummarizedTokens
      ) {
        return checkpoint()
      }
      const tail = hasSummaryInput ? selected.retainedTail : []
      started = true
      request.onStatus?.({ status: 'compacting' })
      const result = await generateSummary(
        request.transformMessage ? summaryMessages.map(request.transformMessage) : summaryMessages,
        harness.models,
        model,
        settings.reserveTokens,
        signal,
        request.instructions?.trim() || undefined,
        selected.previousSummary,
        harness.getThinkingLevel(),
      )
      signal.throwIfAborted()
      if (!result.ok) {
        throw result.error
      }
      if (!result.value.trim()) {
        throw new CompactionError('summarization_failed', 'Compaction returned an empty summary')
      }
      if (!hasSummaryInput) {
        includeFileOperations(summaryMessages, selected.fileOps)
      }
      const files = savedFileOperations(selected.fileOps)
      const summary = [result.value, fileOperationsSummary(files)].filter(Boolean).join('\n\n')
      const retainedTail = (request.transformMessage ? tail.map(request.transformMessage) : tail).map(withoutUsage)
      // Keep original entries for history, but materialize the retained tail
      // after the boundary. Pi can then compact again even after a restore.
      await restoreCompaction(session, {
        summary,
        files,
        tokensBefore,
        retainedTail,
      })
      state.summary = summary
      state.files = files
      state.tokensBefore = tokensBefore
      state.revision++
      completed = await buildCheckpoint(summary)
      state.retry = retryAfterCompaction(
        completed.contextTokens,
        historyTokens(completed.retainedTail),
        model.contextWindow,
      )
    } catch (error) {
      // Only the cancellation itself leaves the conversation unchanged; a failure
      // that raced the abort, such as a partial restore, is still a failure.
      if (started) {
        const cancelled = signal.aborted && error === signal.reason
        request.onStatus?.(
          cancelled
            ? { status: 'cancelled' }
            : { status: 'failed', error: toError(error), rethrown: !automatic?.absorbs(error) },
        )
      }
      throw error
    } finally {
      state.controller = null
    }
    // Outside the try, so a listener that throws here can't also report the compaction as failed.
    request.onStatus?.({ status: 'compacted', checkpoint: completed })
    return completed
  }

  return {
    get revision() {
      return state.revision
    },
    compact: async (request) => (await run(request))!,
    checkpoint,
    contextTokens: async (overheadTokens) =>
      estimateContext(
        withClearedToolResults((await session.buildContext()).messages, state.clearedToolResults),
        overheadTokens,
      ),
    abort: () => state.controller?.abort(),
    prepareRequest: async (messages, request) => {
      request.signal?.throwIfAborted()
      const window = harness.getModel().contextWindow
      if (!(window > 0)) {
        return messages
      }
      const overheadTokens = request.overheadTokens ?? 0
      // A cleared or replaced conversation ends any wait set for the old one.
      if (state.retry && historyTokens(messages) < state.retry.historyTokens) {
        state.retry = null
      }
      const threshold = compactionThreshold(window)
      const visible = withClearedToolResults(messages, state.clearedToolResults)
      // Provider usage already includes the system prompt and tool schemas.
      const estimated = estimateContext(visible, overheadTokens)
      state.requestOverheadTokens = overheadTokens
      if (estimated < threshold) {
        return visible
      }
      // Clearing old tool output needs no model call, so try it before a summary.
      const stale = staleToolResults(visible, recentContextBudget(window))
      for (const { message } of stale) {
        state.clearedToolResults.add(message.toolCallId)
      }
      const prepared = stale.length ? withClearedToolResults(messages, state.clearedToolResults) : visible
      const tokens = estimated - stale.reduce((total, { freedTokens }) => total + freedTokens, 0)
      if (tokens < threshold) {
        return prepared
      }
      // Only now is a summary needed. A window too small to fit one beside the prompt
      // and tools still serves a short chat, but fails here rather than paying for a
      // summary on every request that cannot bring the context under the threshold.
      assertRoomForHistory(window, overheadTokens)
      // Prompt and tool overhead cannot be compacted. Preserve already-small
      // history instead of paying for another summary on every tool step.
      if (tokens < window && historyTokens(prepared) <= recentContextBudget(window)) {
        return prepared
      }
      // Wait out a backoff set by an earlier attempt in this window. Its reply-budget
      // cap keeps it below the window, so a prompt that would not fit always tries.
      if (state.retry?.contextWindow === window && tokens < state.retry.atTokens) {
        return prepared
      }
      // Automatic compaction is proactive. A summary outage must not block a
      // prompt that still fits; the `failed` event tells listeners, with the reason.
      const absorbs = (error: unknown): boolean =>
        !request.signal?.aborted &&
        error instanceof CompactionError &&
        error.code === 'summarization_failed' &&
        tokens < window
      const revision = state.revision
      try {
        await run(request, { absorbs, required: tokens >= replyLimit(window) })
      } catch (error) {
        request.signal?.throwIfAborted()
        if (!absorbs(error)) {
          throw error
        }
        state.retry = compactionRetryAt(tokens, historyTokens(messages), window, compactionRetryGrowth(window))
        return prepared
      }
      const context =
        state.revision === revision
          ? prepared
          : withClearedToolResults((await session.buildContext()).messages, state.clearedToolResults)
      // A huge prompt or tool result can remain too large, with or without a summary.
      // Fail once, visibly, rather than repeatedly charging for futile summaries.
      if (historyTokens(context) + overheadTokens >= window) {
        throw new Error(
          'Context length still exceeds the model window after compaction. Reduce the input or choose a larger model.',
        )
      }
      return context
    },
  }
}
