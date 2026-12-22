/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { piReasoningCapabilities } from '../../../shared/agent-core/reasoning-capabilities.ts'
import {
  isReasoningEffort,
  type ReasoningCapabilities,
  type ReasoningEffort,
} from '../../../shared/reasoning-effort.ts'
import { toError } from '@earendil-works/pi-agent-core'
import type { AgentHarness, Session } from '@earendil-works/pi-agent-core'
import { isDeepStrictEqual } from 'node:util'
import { compactBeforeEachRequest, restoreCompaction, type HarnessCompaction } from '../../../shared/agent-core/compaction.ts'
import { clampThinkingLevel } from '@earendil-works/pi-ai'
import type { MutableModels } from '@earendil-works/pi-ai'
import { cleanupFailure, collect, withCleanupErrors } from '../agent/cleanup-errors.ts'
import type {
  CompactionEvent,
  CompactionStatusListener,
  CompactionTrigger,
  HarnessRuntime,
  PreparedPiBinding,
} from './types.ts'

type BindingCleanupState = {
  readonly binding: PreparedPiBinding
  unsubscribe: (() => void) | null
  disposed: boolean
}

export type PiHarnessRuntimeOptions = {
  readonly harness: AgentHarness
  readonly models: MutableModels
  readonly binding: PreparedPiBinding
  readonly cleanupHarness: () => Promise<void>
  /** Session-backed compaction for this harness; the runtime owns when it runs and how it is cancelled. */
  readonly compaction: HarnessCompaction
  /** Estimated system-prompt and tool-schema tokens, counted before any provider usage is known; read per use as the prompt changes. */
  readonly overheadTokens: () => number
  /** The session the harness writes to; `loadHistory` rewrites it. */
  readonly session: Session
}

/** Assert ownership and install one prepared binding into a mutable Pi registry. */
export const installPreparedBinding = (models: MutableModels, binding: PreparedPiBinding): void => {
  if (binding.piModel.provider !== binding.providerId) {
    throw new Error(
      `Prepared binding owner "${binding.providerId}" does not match Pi provider "${binding.piModel.provider}".`,
    )
  }

  binding.install(models)
  if (!models.getModel(binding.piModel.provider, binding.piModel.id)) {
    throw new Error(`Prepared binding "${binding.providerId}" did not install Pi model "${binding.piModel.id}".`)
  }
}

/** Build cleanup bookkeeping for an attached or not-yet-attached binding. */
const createBindingCleanupState = (
  binding: PreparedPiBinding,
  unsubscribe: (() => void) | null = null,
): BindingCleanupState => ({
  binding,
  unsubscribe,
  disposed: false,
})

/** Run every outstanding cleanup action and return normalized failures. */
const cleanupBindingState = async (state: BindingCleanupState): Promise<Error[]> => {
  const errors: Error[] = []

  if (state.unsubscribe) {
    const unsubscribe = state.unsubscribe
    await collect(errors, () => {
      unsubscribe()
      state.unsubscribe = null
    })
  }

  if (!state.disposed) {
    await collect(errors, async () => {
      await state.binding.dispose()
      state.disposed = true
    })
  }

  return errors
}

/** Resolve the effective native effort, including Pi's supported-level aliases. */
const currentReasoningEffort = (
  harness: AgentHarness,
  capabilities: ReasoningCapabilities = piReasoningCapabilities(harness.getModel()),
): ReasoningEffort | undefined => {
  const level = harness.getThinkingLevel()
  const model = harness.getModel()
  if (!model || !capabilities.efforts.length) return undefined
  if (capabilities.kind === 'toggle') return level === 'off' ? 'none' : 'high'
  const nativeLevel = level === 'off' ? level : clampThinkingLevel(model, level)
  const mapped = model.thinkingLevelMap?.[nativeLevel]
  const effort = mapped ?? (nativeLevel === 'off' ? 'none' : nativeLevel)
  return isReasoningEffort(effort) && capabilities.efforts.includes(effort) ? effort : undefined
}

/** Keep the selected level concrete when a model cannot honor the inherited effort. */
const ensureSupportedReasoningEffort = async (
  harness: AgentHarness,
  capabilities: ReasoningCapabilities = piReasoningCapabilities(harness.getModel()),
): Promise<void> => {
  const efforts = capabilities.efforts
  if (efforts.length && currentReasoningEffort(harness, capabilities) === undefined) {
    const effort = efforts.includes('medium') ? 'medium' : (efforts.find((level) => level !== 'none') ?? efforts[0]!)
    await harness.setThinkingLevel(effort === 'none' ? 'off' : effort)
  }
}

/**
 * Wrap one Pi harness and mutable registry with binding and transaction ownership.
 * The initial binding must already be installed in `models`.
 */
export const createPiHarnessRuntime = async (options: PiHarnessRuntimeOptions): Promise<HarnessRuntime> => {
  const { harness, models } = options
  await harness.setSteeringMode('one-at-a-time')
  await ensureSupportedReasoningEffort(harness, options.binding.reasoningCapabilities)
  const initialUnsubscribe = options.binding.attach(harness)
  let activeBinding: BindingCleanupState | null = createBindingCleanupState(options.binding, initialUnsubscribe)
  const retiredBindings = new Set<BindingCleanupState>()
  const runtimeSubscriptions = new Set<() => void>()
  const compactionListeners = new Set<CompactionStatusListener>()
  // Prompts and manual compactions share one lane: both write the session, and
  // abort, transitions and disposal wait on whichever is running. A non-null
  // controller means the lane is taken.
  let operationController: AbortController | null = null
  let transitionActive = false
  let disposed = false
  let disposePromise: Promise<void> | null = null
  let operationDone: Promise<void> = Promise.resolve()
  let transitionDone: Promise<void> = Promise.resolve()

  /** Retire a binding now and retain failed work for the runtime disposal pass. */
  const retireBinding = async (state: BindingCleanupState): Promise<Error[]> => {
    retiredBindings.add(state)
    const errors = await cleanupBindingState(state)
    if (state.unsubscribe === null && state.disposed) retiredBindings.delete(state)
    return errors
  }

  /** Reject an operation after disposing the prepared binding whose ownership was transferred in. */
  const rejectOwnedBinding = async (binding: PreparedPiBinding, error: Error): Promise<never> => {
    const cleanupErrors = await retireBinding(createBindingCleanupState(binding))
    throw withCleanupErrors(error, cleanupErrors)
  }

  /** Enter the single transition lane and expose a completion promise to disposal. */
  const beginTransition = (): (() => void) => {
    const completion = Promise.withResolvers<void>()
    transitionActive = true
    transitionDone = completion.promise
    return () => {
      transitionActive = false
      completion.resolve()
    }
  }

  /** Restore the live model/provider and detach a failed candidate before durable rollback. */
  const restoreLiveBinding = async (
    previous: BindingCleanupState,
    candidate: BindingCleanupState,
    modelChangeAttempted: boolean,
    previousThinking: ReturnType<AgentHarness['getThinkingLevel']>,
  ): Promise<Error[]> => {
    const errors: Error[] = []

    await collect(errors, () => {
      installPreparedBinding(models, previous.binding)
    })

    if (modelChangeAttempted) {
      await collect(errors, async () => {
        await harness.setModel(previous.binding.piModel)
        await harness.setThinkingLevel(previousThinking)
      })
    }

    if (candidate.binding.providerId !== previous.binding.providerId) {
      models.deleteProvider(candidate.binding.providerId)
    }

    if (candidate.unsubscribe) {
      const unsubscribe = candidate.unsubscribe
      await collect(errors, () => {
        unsubscribe()
        candidate.unsubscribe = null
      })
    }
    return errors
  }

  const subscribe: HarnessRuntime['subscribe'] = (listener) => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    const unsubscribeHarness = harness.subscribe(listener)
    let subscribed = true
    const unsubscribe = () => {
      if (!subscribed) return
      subscribed = false
      runtimeSubscriptions.delete(unsubscribe)
      unsubscribeHarness()
    }
    runtimeSubscriptions.add(unsubscribe)
    return unsubscribe
  }

  const registerToolCallGate: HarnessRuntime['registerToolCallGate'] = (handler) => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    const unsubscribe = harness.on('tool_call', handler)
    runtimeSubscriptions.add(unsubscribe)
  }

  const steer: HarnessRuntime['steer'] = (text) => harness.steer(text)

  const compactionStatusEmitter =
    (trigger: CompactionTrigger) =>
    (event: CompactionEvent): void => {
      for (const listener of compactionListeners) listener(event, trigger)
    }

  const onCompactionStatus: HarnessRuntime['onCompactionStatus'] = (listener) => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    compactionListeners.add(listener)
    const unsubscribe = () => {
      compactionListeners.delete(listener)
      runtimeSubscriptions.delete(unsubscribe)
    }
    runtimeSubscriptions.add(unsubscribe)
    return unsubscribe
  }

  runtimeSubscriptions.add(
    compactBeforeEachRequest(harness, options.compaction, () => ({
      signal: operationController?.signal,
      overheadTokens: options.overheadTokens(),
      onStatus: compactionStatusEmitter('automatic'),
    })),
  )

  const operationActive = (): boolean => operationController !== null

  /** Claim the shared lane for one session-writing operation. */
  const runExclusive = async <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    if (!activeBinding) throw new Error('Harness runtime is deactivated.')
    if (operationActive()) throw new Error('A harness operation is active.')
    if (transitionActive) throw new Error('A harness binding transition is active.')

    const completion = Promise.withResolvers<void>()
    const controller = new AbortController()
    operationDone = completion.promise
    operationController = controller

    try {
      return await operation(controller.signal)
    } finally {
      operationController = null
      completion.resolve()
    }
  }

  const prompt: HarnessRuntime['prompt'] = (text) =>
    runExclusive(async () => {
      const message = await harness.prompt(text)
      await harness.waitForIdle()
      return message
    })

  const compact: HarnessRuntime['compact'] = (instructions) =>
    runExclusive(async (signal) => {
      try {
        return await options.compaction.compact({
          instructions,
          signal,
          overheadTokens: options.overheadTokens(),
          onStatus: compactionStatusEmitter('manual'),
        })
      } catch (error) {
        // Only the cancellation itself means the conversation is unchanged; a
        // failure that raced the abort, such as a partial restore, still surfaces.
        if (signal.aborted && error === signal.reason) return null
        throw error
      }
    })

  const contextUsage: HarnessRuntime['contextUsage'] = async () => ({
    used: await options.compaction.contextTokens(options.overheadTokens()),
    size: harness.getModel().contextWindow,
  })

  const checkpoint: HarnessRuntime['checkpoint'] = () => options.compaction.checkpoint()

  const loadHistory: HarnessRuntime['loadHistory'] = ({ messages, checkpoint: restored }) =>
    runExclusive(async () => {
      await options.session.moveTo(null)
      if (restored) await restoreCompaction(options.session, restored)
      for (const message of messages) await options.session.appendMessage(message)
    })

  const abort: HarnessRuntime['abort'] = async () => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    // A manual compaction runs outside Pi's run, so harness.abort() returns
    // while it may still be writing the session. Callers such as ACP resume
    // reopen that history next, so wait for the lane to clear. Capture it now:
    // once the aborted operation ends, the next one may claim the lane, and it
    // was never aborted.
    const aborted = operationDone
    operationController?.abort()
    try {
      await harness.abort()
    } finally {
      await aborted
    }
  }

  const currentProviderId = (): string | null => activeBinding?.binding.providerId ?? null

  /** Detaches one live binding while retaining an irreversible cleanup failure. */
  const detachForDeactivation = (
    previous: BindingCleanupState,
    onPersistFailure: 'restore-binding' | 'remain-deactivated',
  ): Error | null => {
    try {
      previous.unsubscribe?.()
      previous.unsubscribe = null
      return null
    } catch (error) {
      const failure = toError(error)
      if (onPersistFailure === 'restore-binding') throw failure
      previous.unsubscribe = null
      return failure
    }
  }

  /** Restores a binding after reversible persistence fails. */
  const restoreAfterPersistFailure = async (previous: BindingCleanupState, failure: Error): Promise<never> => {
    try {
      installPreparedBinding(models, previous.binding)
      const unsubscribe = previous.binding.attach(harness)
      activeBinding = createBindingCleanupState(previous.binding, unsubscribe)
    } catch (restoreError) {
      models.deleteProvider(previous.binding.providerId)
      const cleanupErrors = await retireBinding(previous)
      throw withCleanupErrors(failure, [toError(restoreError), ...cleanupErrors])
    }
    throw failure
  }

  const switchBinding: HarnessRuntime['switchBinding'] = async (binding, transaction, switchOptions) => {
    if (disposed) return rejectOwnedBinding(binding, new Error('Harness runtime is disposed.'))
    if (operationActive()) return rejectOwnedBinding(binding, new Error('A harness operation is active.'))
    if (transitionActive) return rejectOwnedBinding(binding, new Error('A harness binding transition is active.'))
    if (!activeBinding) return rejectOwnedBinding(binding, new Error('Harness runtime is deactivated.'))

    const finishTransition = beginTransition()
    const previous = activeBinding
    const candidate = createBindingCleanupState(binding)
    const previousThinking = harness.getThinkingLevel()
    let modelChangeAttempted = false

    try {
      await harness.waitForIdle()
      if (disposed) return rejectOwnedBinding(binding, new Error('Harness runtime is disposed.'))

      const modelChanged = !isDeepStrictEqual(previous.binding.piModel, binding.piModel)
      const shouldActivate =
        switchOptions.forceReplace || modelChanged || previous.binding.providerId !== binding.providerId

      if (!shouldActivate) {
        try {
          await transaction.commit()
          await transaction.finalize()
        } catch (error) {
          const cleanupErrors = await retireBinding(candidate)
          throw withCleanupErrors(toError(error), cleanupErrors)
        }

        const cleanupErrors = await retireBinding(candidate)
        if (cleanupErrors.length > 0) throw cleanupFailure('Prepared binding cleanup failed.', cleanupErrors)
        return
      }

      try {
        await transaction.commit()
      } catch (error) {
        const cleanupErrors = await retireBinding(candidate)
        throw withCleanupErrors(toError(error), cleanupErrors)
      }

      try {
        installPreparedBinding(models, binding)
        candidate.unsubscribe = binding.attach(harness)
        if (modelChanged) {
          modelChangeAttempted = true
          await harness.setModel(binding.piModel)
          await ensureSupportedReasoningEffort(harness, binding.reasoningCapabilities)
        }
      } catch (error) {
        const rollbackErrors = await restoreLiveBinding(previous, candidate, modelChangeAttempted, previousThinking)
        await collect(rollbackErrors, transaction.rollback)
        rollbackErrors.push(...(await retireBinding(candidate)))
        throw withCleanupErrors(toError(error), rollbackErrors)
      }

      activeBinding = candidate
      const postCommitErrors: Error[] = []
      await collect(postCommitErrors, transaction.finalize)
      if (previous.binding.providerId !== binding.providerId) models.deleteProvider(previous.binding.providerId)
      postCommitErrors.push(...(await retireBinding(previous)))
      if (postCommitErrors.length > 0) {
        throw cleanupFailure('Binding switch post-commit cleanup failed.', postCommitErrors)
      }
    } finally {
      finishTransition()
    }
  }

  const deactivate: HarnessRuntime['deactivate'] = async (persist, deactivateOptions) => {
    if (disposed) throw new Error('Harness runtime is disposed.')
    if (operationActive()) throw new Error('A harness operation is active.')
    if (transitionActive) throw new Error('A harness binding transition is active.')
    if (!activeBinding) throw new Error('Harness runtime is deactivated.')

    const finishTransition = beginTransition()
    const previous = activeBinding

    try {
      await harness.waitForIdle()
      if (disposed) throw new Error('Harness runtime is disposed.')

      const unsubscribeError = detachForDeactivation(previous, deactivateOptions.onPersistFailure)

      models.deleteProvider(previous.binding.providerId)
      activeBinding = null

      try {
        await persist()
      } catch (error) {
        if (deactivateOptions.onPersistFailure === 'restore-binding') {
          return restoreAfterPersistFailure(previous, toError(error))
        }

        const cleanupErrors = [
          ...(unsubscribeError === null ? [] : [unsubscribeError]),
          ...(await retireBinding(previous)),
        ]
        throw withCleanupErrors(toError(error), cleanupErrors)
      }

      const cleanupErrors = [
        ...(unsubscribeError === null ? [] : [unsubscribeError]),
        ...(await retireBinding(previous)),
      ]
      if (cleanupErrors.length > 0) throw cleanupFailure('Deactivated binding cleanup failed.', cleanupErrors)
    } finally {
      finishTransition()
    }
  }

  const dispose: HarnessRuntime['dispose'] = () => {
    if (disposePromise) return disposePromise
    disposed = true

    disposePromise = (async () => {
      const errors: Error[] = []

      if (operationActive()) {
        operationController?.abort()
        await collect(errors, async () => {
          await harness.abort()
        })
        await operationDone
      }

      await transitionDone

      for (const unsubscribe of [...runtimeSubscriptions]) {
        await collect(errors, unsubscribe)
      }
      runtimeSubscriptions.clear()

      if (activeBinding) {
        models.deleteProvider(activeBinding.binding.providerId)
        const current = activeBinding
        activeBinding = null
        errors.push(...(await retireBinding(current)))
      }

      for (const retired of [...retiredBindings]) {
        errors.push(...(await retireBinding(retired)))
      }

      await collect(errors, options.cleanupHarness)

      if (errors.length > 0) throw cleanupFailure('Harness runtime disposal failed.', errors)
    })()

    return disposePromise
  }

  const reasoning = {
    capabilities: () => activeBinding?.binding.reasoningCapabilities ?? piReasoningCapabilities(harness.getModel()),
    current: () => currentReasoningEffort(harness, reasoning.capabilities()),
    set: async (effort: ReasoningEffort): Promise<void> => {
      if (disposed || !activeBinding) throw new Error('Harness runtime is unavailable.')
      if (operationActive() || transitionActive) throw new Error('Wait for the current operation to finish.')
      if (!reasoning.capabilities().efforts.includes(effort)) throw new Error('Unsupported reasoning effort.')
      const finish = beginTransition()
      try {
        await harness.setThinkingLevel(effort === 'none' ? 'off' : effort)
      } finally {
        finish()
      }
    },
  }
  return {
    reasoning,
    subscribe,
    registerToolCallGate,
    steer,
    prompt,
    compact,
    onCompactionStatus,
    contextUsage,
    checkpoint,
    loadHistory,
    abort,
    currentProviderId,
    switchBinding,
    deactivate,
    dispose,
  }
}
