/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, test } from 'bun:test'
import { InMemorySessionRepo } from '@earendil-works/pi-agent-core'
import type { AgentHarness, Session } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Context, MutableModels } from '@earendil-works/pi-ai'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'
import { NothingToCompactError } from '../../../shared/agent-core/compaction.ts'
import { createHarnessRuntime } from '../agent/harness.ts'
import type { HarnessBindingTransaction, HarnessRuntime, PreparedPiBinding } from './types.ts'

const captureRejection = async (operation: Promise<unknown>): Promise<unknown> => {
  try {
    await operation
  } catch (error) {
    return error
  }
  throw new Error('Expected operation to reject.')
}

type PackageManifest = {
  readonly dependencies?: Readonly<Record<string, string>>
}

const packageManifest = (await Bun.file(new URL('../../package.json', import.meta.url)).json()) as PackageManifest

type TestBinding = {
  readonly binding: PreparedPiBinding
  readonly faux: ReturnType<typeof fauxProvider>
  readonly installedModels: MutableModels[]
  readonly attachedHarnesses: AgentHarness[]
  readonly counts: {
    install: number
    attach: number
    unsubscribe: number
    dispose: number
  }
}

const createTestBinding = (
  providerId: string,
  modelId: string,
  options: {
    readonly reasoning?: boolean
    readonly contextWindow?: number
    readonly responses?: FauxResponseStep[]
    readonly events?: string[]
    readonly onAttach?: (harness: AgentHarness) => (() => void) | undefined
    readonly unsubscribeFailure?: Error
    readonly disposeFailures?: Error[]
    readonly installFailure?: Error
  } = {},
): TestBinding => {
  const faux = fauxProvider({
    api: `${providerId}-faux`,
    provider: providerId,
    models: [{ id: modelId, reasoning: options.reasoning, contextWindow: options.contextWindow }],
  })
  if (options.responses) faux.setResponses(options.responses)

  const installedModels: MutableModels[] = []
  const attachedHarnesses: AgentHarness[] = []
  const counts = { install: 0, attach: 0, unsubscribe: 0, dispose: 0 }
  const disposeFailures = [...(options.disposeFailures ?? [])]

  const binding: PreparedPiBinding = {
    providerId,
    wireModel: modelId,
    persistsCredentialStatus: false,
    piModel: faux.getModel(),
    install: (models) => {
      options.events?.push(`${providerId}:install`)
      counts.install += 1
      installedModels.push(models)
      if (options.installFailure) throw options.installFailure
      models.setProvider(faux.provider)
    },
    attach: (harness) => {
      options.events?.push(`${providerId}:attach`)
      counts.attach += 1
      attachedHarnesses.push(harness)
      const detachHook = options.onAttach?.(harness)
      let subscribed = true
      return () => {
        if (!subscribed) return
        options.events?.push(`${providerId}:unsubscribe`)
        counts.unsubscribe += 1
        if (options.unsubscribeFailure) throw options.unsubscribeFailure
        subscribed = false
        detachHook?.()
      }
    },
    dispose: async () => {
      options.events?.push(`${providerId}:dispose`)
      counts.dispose += 1
      const failure = disposeFailures.shift()
      if (failure) throw failure
    },
  }

  return { binding, faux, installedModels, attachedHarnesses, counts }
}

const runtimes: HarnessRuntime[] = []

/** Records durable transaction phases with optional injected failures. */
const persistenceTransaction = (
  events: string[],
  failures: {
    readonly commit?: Error
    readonly rollback?: Error
    readonly finalize?: Error
  } = {},
): HarnessBindingTransaction => ({
  commit: async () => {
    events.push('persist')
    if (failures.commit) throw failures.commit
  },
  rollback: async () => {
    events.push('rollback-persist')
    if (failures.rollback) throw failures.rollback
  },
  finalize: async () => {
    events.push('finalize-persist')
    if (failures.finalize) throw failures.finalize
  },
})

const createRuntime = async (binding: PreparedPiBinding, session?: Session): Promise<HarnessRuntime> => {
  const runtime = await createHarnessRuntime(
    {
      cwd: process.cwd(),
      thinking: 'off',
    },
    binding,
    session,
  )
  runtimes.push(runtime)
  return runtime
}

afterEach(async () => {
  const pending = runtimes.splice(0)
  await Promise.allSettled(pending.map((runtime) => runtime.dispose()))
})

describe('CLI provider dependency alignment', () => {
  test('pins every Pi package to 0.82.1', () => {
    expect(packageManifest.dependencies).toMatchObject({
      '@earendil-works/pi-agent-core': '0.82.1',
      '@earendil-works/pi-ai': '0.82.1',
      '@earendil-works/pi-coding-agent': '0.82.1',
      '@earendil-works/pi-tui': '0.82.1',
    })
  })
})

describe('HarnessRuntime', () => {
  test('initializes mandatory reasoning to medium and reports explicit levels, including its initial value', async () => {
    const active = createTestBinding('reasoning', 'model', { reasoning: true })
    const runtime = await createRuntime(active.binding)
    expect(runtime.reasoning.current()).toBe('medium')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('medium')
    await runtime.reasoning.set('high')
    expect(runtime.reasoning.current()).toBe('high')
    await runtime.reasoning.set('medium')
    expect(runtime.reasoning.current()).toBe('medium')
    await expect(runtime.reasoning.set('none')).rejects.toThrow('Unsupported')
    expect(runtime.reasoning.current()).toBe('medium')
    await runtime.dispose()
    await expect(runtime.reasoning.set('high')).rejects.toThrow('unavailable')
  })

  test('normalizes inherited effort on model switches and preserves a supported explicit choice', async () => {
    const plain = createTestBinding('plain', 'plain')
    const runtime = await createRuntime(plain.binding)
    const first = createTestBinding('thinking-a', 'thinking-a', { reasoning: true })
    await runtime.switchBinding(first.binding, persistenceTransaction([]), { forceReplace: false })
    expect(runtime.reasoning.current()).toBe('medium')
    expect(plain.attachedHarnesses[0]?.getThinkingLevel()).toBe('medium')
    await runtime.reasoning.set('low')
    const second = createTestBinding('thinking-b', 'thinking-b', { reasoning: true })
    await runtime.switchBinding(second.binding, persistenceTransaction([]), { forceReplace: false })
    expect(runtime.reasoning.current()).toBe('low')
  })

  test('refreshes effort capabilities when force-replacing the same model identifier', async () => {
    const initial = createTestBinding('profile', 'model')
    const runtime = await createRuntime(initial.binding)
    expect(runtime.reasoning.capabilities().efforts).toEqual([])
    const replacement = createTestBinding('profile', 'model', { reasoning: true })
    await runtime.switchBinding(replacement.binding, persistenceTransaction([]), { forceReplace: true })
    expect(runtime.reasoning.capabilities().efforts).toContain('medium')
    expect(runtime.reasoning.current()).toBe('medium')
    expect(initial.attachedHarnesses[0]?.getModel()).toBe(replacement.binding.piModel)
  })

  test('preserves an explicit supported invocation level', async () => {
    const active = createTestBinding('reasoning', 'explicit', { reasoning: true })
    const runtime = await createHarnessRuntime({ cwd: process.cwd(), thinking: 'high' }, active.binding)
    runtimes.push(runtime)
    expect(runtime.reasoning.current()).toBe('high')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('high')
  })

  test('reports a mapped native level instead of advertising its Pi alias', async () => {
    const active = createTestBinding('reasoning', 'alias', { reasoning: true })
    const runtime = await createRuntime({
      ...active.binding,
      piModel: { ...active.binding.piModel, thinkingLevelMap: { off: 'low' } },
    })
    expect(runtime.reasoning.current()).toBe('low')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('off')
  })

  test('initializes to the lowest supported level when medium is unavailable', async () => {
    const active = createTestBinding('reasoning', 'limited', { reasoning: true })
    const runtime = await createRuntime({
      ...active.binding,
      piModel: { ...active.binding.piModel, thinkingLevelMap: { off: null, minimal: null, medium: null } },
    })
    expect(runtime.reasoning.current()).toBe('low')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('low')
  })

  test('fallback skips off when an enabled level exists', async () => {
    const active = createTestBinding('reasoning', 'limited', { reasoning: true })
    const runtime = await createHarnessRuntime(
      { cwd: process.cwd(), thinking: 'medium' },
      {
        ...active.binding,
        piModel: {
          ...active.binding.piModel,
          thinkingLevelMap: { off: 'none', minimal: null, medium: 'unsupported-alias' },
        },
      },
    )
    runtimes.push(runtime)
    expect(runtime.reasoning.current()).toBe('low')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('low')
  })

  test('preserves a supported disabled state and normalizes its wire value', async () => {
    const active = createTestBinding('reasoning', 'optional', { reasoning: true })
    const runtime = await createRuntime({
      ...active.binding,
      piModel: { ...active.binding.piModel, thinkingLevelMap: { off: 'none' } },
    })
    expect(runtime.reasoning.current()).toBe('none')
    await runtime.reasoning.set('high')
    await runtime.reasoning.set('none')
    expect(active.attachedHarnesses[0]?.getThinkingLevel()).toBe('off')
    expect(runtime.reasoning.current()).toBe('none')
  })

  test('serializes effort writes with prompts and other configuration transitions', async () => {
    const active = createTestBinding('reasoning', 'model', { reasoning: true })
    const runtime = await createRuntime(active.binding)
    const harness = active.attachedHarnesses[0]!
    const gate = Promise.withResolvers<void>()
    const setThinkingLevel = harness.setThinkingLevel.bind(harness)
    harness.setThinkingLevel = async (level) => {
      await gate.promise
      await setThinkingLevel(level)
    }
    const change = runtime.reasoning.set('high')
    await expect(runtime.reasoning.set('low')).rejects.toThrow('current operation')
    await expect(runtime.prompt('wait')).rejects.toThrow('transition')
    gate.resolve()
    await change
    expect(runtime.reasoning.current()).toBe('high')
    harness.setThinkingLevel = setThinkingLevel
    await runtime.reasoning.set('low')
    expect(runtime.reasoning.current()).toBe('low')
  })

  test('nonreasoning models expose no effort and reject changes', async () => {
    const runtime = await createRuntime(createTestBinding('plain', 'plain').binding)
    expect(runtime.reasoning.capabilities().efforts).toEqual([])
    expect(runtime.reasoning.current()).toBeUndefined()
    await expect(runtime.reasoning.set('high')).rejects.toThrow('Unsupported')
  })

  test('owns one harness, one mutable model registry, and one attached binding behind a narrow surface', async () => {
    const active = createTestBinding('profile-a', 'model-a')
    await createRuntime(active.binding)

    expect(active.counts).toMatchObject({ install: 1, attach: 1, unsubscribe: 0, dispose: 0 })
    expect(active.installedModels).toHaveLength(1)
    expect(active.attachedHarnesses).toHaveLength(1)
    expect(active.attachedHarnesses[0]?.models).toBe(active.installedModels[0])
    expect(active.installedModels[0]?.getModels()).toEqual([active.binding.piModel])
  })

  test('delegates event subscriptions and the tool-call gate without exposing the raw harness', async () => {
    const active = createTestBinding('profile-a', 'model-a', {
      responses: [
        fauxAssistantMessage(fauxToolCall('bash', { command: 'exit 99' })),
        fauxAssistantMessage('blocked safely'),
      ],
    })
    const runtime = await createRuntime(active.binding)
    const eventTypes: string[] = []
    const gatedTools: string[] = []
    const unsubscribe = runtime.subscribe((event) => {
      eventTypes.push(event.type)
    })
    runtime.registerToolCallGate(async (event) => {
      gatedTools.push(event.toolName)
      return { block: true, reason: 'test gate' }
    })

    const result = await runtime.prompt('use bash')
    unsubscribe()

    expect(result.stopReason).toBe('stop')
    expect(gatedTools).toEqual(['bash'])
    expect(eventTypes).toContain('agent_start')
    expect(active.faux.state.callCount).toBe(2)
  })

  test('passes steering text through to the active Pi harness', async () => {
    const firstResponse = Promise.withResolvers<AssistantMessage>()
    const firstResponseStarted = Promise.withResolvers<void>()
    const steeredContexts: unknown[] = []
    const active = createTestBinding('profile-a', 'model-a', {
      responses: [
        async () => {
          firstResponseStarted.resolve()
          return firstResponse.promise
        },
        (context) => {
          steeredContexts.push(context.messages.at(-1))
          return fauxAssistantMessage('steered')
        },
      ],
    })
    const runtime = await createRuntime(active.binding)
    const prompt = runtime.prompt('initial prompt')
    await firstResponseStarted.promise

    await runtime.steer('change direction')
    firstResponse.resolve(fauxAssistantMessage('first response'))
    const result = await prompt

    expect(result.content).toContainEqual({ type: 'text', text: 'steered' })
    expect(steeredContexts).toEqual([
      {
        role: 'user',
        content: [{ type: 'text', text: 'change direction' }],
        timestamp: expect.any(Number),
      },
    ])
  })

  test('rethrows a thrown prompt failure', async () => {
    const promptFailure = new Error('before-agent-start failed')
    const active = createTestBinding('profile-a', 'model-a', {
      onAttach: (harness) =>
        harness.on('before_agent_start', () => {
          throw promptFailure
        }),
    })
    const runtime = await createRuntime(active.binding)

    await expect(runtime.prompt('fail')).rejects.toThrow('before-agent-start failed')
  })

  test('rejects concurrent prompt, switch, and deactivation from its own prompt-active state', async () => {
    const response = Promise.withResolvers<AssistantMessage>()
    const active = createTestBinding('profile-a', 'model-a', { responses: [() => response.promise] })
    const candidate = createTestBinding('profile-b', 'model-b')
    const runtime = await createRuntime(active.binding)
    const promptPromise = runtime.prompt('slow')
    let deactivatePersistCalls = 0

    await expect(runtime.prompt('concurrent')).rejects.toThrow('operation is active')
    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction([]), { forceReplace: false }),
    ).rejects.toThrow('operation is active')
    await expect(
      runtime.deactivate(
        async () => {
          deactivatePersistCalls += 1
        },
        { onPersistFailure: 'restore-binding' },
      ),
    ).rejects.toThrow('operation is active')

    expect(candidate.counts.dispose).toBe(1)
    expect(deactivatePersistCalls).toBe(0)

    response.resolve(fauxAssistantMessage('done'))
    await promptPromise
  })

  test('switches binding in persist-activation-commit order and detaches the old provider', async () => {
    const events: string[] = []
    const active = createTestBinding('profile-a', 'model-a', { events })
    const candidate = createTestBinding('profile-b', 'model-b', { events })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    runtime.subscribe((event) => {
      if (event.type === 'model_update') events.push(`model:${event.model.provider}/${event.model.id}`)
    })
    events.length = 0

    await runtime.switchBinding(candidate.binding, persistenceTransaction(events), { forceReplace: false })

    expect(events).toEqual([
      'persist',
      'profile-b:install',
      'profile-b:attach',
      'model:profile-b/model-b',
      'finalize-persist',
      'profile-a:unsubscribe',
      'profile-a:dispose',
    ])
    expect(models?.getProvider('profile-a')).toBeUndefined()
    expect(models?.getProvider('profile-b')).toBeDefined()
    expect(candidate.installedModels).toEqual([models])
    expect(runtime.currentProviderId()).toBe('profile-b')
  })

  test('does not alter the live binding when atomic persistence rejects', async () => {
    const events: string[] = []
    const active = createTestBinding('profile-a', 'model-a', {
      events,
      responses: [fauxAssistantMessage('old provider')],
    })
    const candidate = createTestBinding('profile-b', 'model-b', { events })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    runtime.subscribe((event) => {
      if (event.type === 'model_update') events.push(`model:${event.model.provider}/${event.model.id}`)
    })
    events.length = 0

    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction(events, { commit: new Error('disk full') }), {
        forceReplace: false,
      }),
    ).rejects.toThrow('disk full')

    expect(events).toEqual(['persist', 'profile-b:dispose'])
    expect(active.counts).toMatchObject({ attach: 1, unsubscribe: 0, dispose: 0 })
    expect(candidate.counts).toMatchObject({ attach: 0, unsubscribe: 0, dispose: 1 })
    expect(models?.getProvider('profile-a')).toBeDefined()
    expect(runtime.currentProviderId()).toBe('profile-a')
    expect(models?.getProvider('profile-b')).toBeUndefined()
    expect((await runtime.prompt('which provider?')).content).toContainEqual({ type: 'text', text: 'old provider' })
  })

  test('restores durable selection and the old provider when installation fails after persistence', async () => {
    const events: string[] = []
    const active = createTestBinding('profile-a', 'model-a', {
      events,
      responses: [fauxAssistantMessage('old provider')],
    })
    const installFailure = new Error('provider install failed')
    const candidate = createTestBinding('profile-b', 'model-b', { events, installFailure })
    const runtime = await createRuntime(active.binding)
    events.length = 0

    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction(events), { forceReplace: false }),
    ).rejects.toBe(installFailure)

    expect(events).toEqual([
      'persist',
      'profile-b:install',
      'profile-a:install',
      'rollback-persist',
      'profile-b:dispose',
    ])
    expect((await runtime.prompt('which provider?')).content).toContainEqual({ type: 'text', text: 'old provider' })
  })

  test('restores durable selection and emits a truthful new-to-old pair after partial setModel failure', async () => {
    const events: string[] = []
    const active = createTestBinding('profile-a', 'model-a', {
      events,
      responses: [fauxAssistantMessage('old provider')],
    })
    const candidate = createTestBinding('profile-b', 'model-b', { events })
    const runtime = await createRuntime(active.binding)
    const harness = active.attachedHarnesses[0]
    if (!harness) throw new Error('active binding must attach to a harness')
    const setModel = harness.setModel.bind(harness)
    harness.setModel = async (model) => {
      await setModel(model)
      if (model.provider === candidate.binding.providerId) throw new Error('setModel failed after update')
    }
    runtime.subscribe((event) => {
      if (event.type === 'model_update') events.push(`model:${event.model.provider}/${event.model.id}`)
    })
    events.length = 0

    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction(events), { forceReplace: false }),
    ).rejects.toThrow('setModel failed after update')

    expect(events).toEqual([
      'persist',
      'profile-b:install',
      'profile-b:attach',
      'model:profile-b/model-b',
      'profile-a:install',
      'model:profile-a/model-a',
      'profile-b:unsubscribe',
      'rollback-persist',
      'profile-b:dispose',
    ])
    expect((await runtime.prompt('which provider?')).content).toContainEqual({ type: 'text', text: 'old provider' })
  })

  test('force-replaces a same-provider credential closure without adding a model entry', async () => {
    const active = createTestBinding('profile-a', 'model-a', { responses: [fauxAssistantMessage('old closure')] })
    const candidate = createTestBinding('profile-a', 'model-a', { responses: [fauxAssistantMessage('new closure')] })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    const modelUpdates: string[] = []
    runtime.subscribe((event) => {
      if (event.type === 'model_update') modelUpdates.push(event.model.id)
    })

    await runtime.switchBinding(candidate.binding, persistenceTransaction([]), { forceReplace: true })

    expect(models?.getProviders()).toHaveLength(1)
    expect(models?.getModels()).toEqual([candidate.binding.piModel])
    expect(modelUpdates).toEqual([])
    expect(active.counts).toMatchObject({ unsubscribe: 1, dispose: 1 })
    expect((await runtime.prompt('which closure?')).content).toContainEqual({ type: 'text', text: 'new closure' })
    expect(active.faux.state.callCount).toBe(0)
    expect(candidate.faux.state.callCount).toBe(1)
  })

  test('restores a deactivated binding when profile-removal persistence fails', async () => {
    const events: string[] = []
    const active = createTestBinding('profile-a', 'model-a', {
      events,
      responses: [fauxAssistantMessage('restored')],
    })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    events.length = 0

    await expect(
      runtime.deactivate(
        async () => {
          events.push('persist')
          throw new Error('disk full')
        },
        { onPersistFailure: 'restore-binding' },
      ),
    ).rejects.toThrow('disk full')

    expect(events).toEqual(['profile-a:unsubscribe', 'persist', 'profile-a:install', 'profile-a:attach'])
    expect(active.counts).toMatchObject({ install: 2, attach: 2, unsubscribe: 1, dispose: 0 })
    expect(models?.getProvider('profile-a')).toBeDefined()
    expect((await runtime.prompt('still active?')).content).toContainEqual({ type: 'text', text: 'restored' })
  })

  test('retries a restore-binding unsubscribe failure during disposal', async () => {
    const unsubscribeFailure = new Error('unsubscribe failed')
    const active = createTestBinding('profile-a', 'model-a', { unsubscribeFailure })
    const runtime = await createRuntime(active.binding)

    await expect(
      runtime.deactivate(
        async () => {
          throw new Error('persistence must not run')
        },
        { onPersistFailure: 'restore-binding' },
      ),
    ).rejects.toBe(unsubscribeFailure)
    expect(active.counts.unsubscribe).toBe(1)

    await expect(runtime.dispose()).rejects.toThrow('Harness runtime disposal failed.')
    expect(active.counts.unsubscribe).toBeGreaterThan(1)
  })

  test('remains deactivated when local persistence fails after irreversible logout', async () => {
    const events: string[] = []
    const active = createTestBinding('thunderbolt', 'managed-model', { events })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    events.length = 0

    await expect(
      runtime.deactivate(
        async () => {
          events.push('persist')
          throw new Error('disk full')
        },
        { onPersistFailure: 'remain-deactivated' },
      ),
    ).rejects.toThrow('disk full')

    expect(events).toEqual(['thunderbolt:unsubscribe', 'persist', 'thunderbolt:dispose'])
    expect(models?.getProvider('thunderbolt')).toBeUndefined()
    expect(runtime.currentProviderId()).toBeNull()
    expect(active.counts).toMatchObject({ attach: 1, unsubscribe: 1, dispose: 1 })
    await expect(runtime.prompt('must not run')).rejects.toThrow('deactivated')
  })

  test('finishes irreversible deactivation and aggregates unsubscribe, persistence, and disposal failures', async () => {
    const events: string[] = []
    const unsubscribeFailure = new Error('unsubscribe failed')
    const persistenceFailure = new Error('disk full')
    const disposalFailure = new Error('binding dispose failed')
    const active = createTestBinding('thunderbolt', 'managed-model', {
      events,
      unsubscribeFailure,
      disposeFailures: [disposalFailure],
    })
    const runtime = await createRuntime(active.binding)
    const models = active.installedModels[0]
    events.length = 0

    const failure = await captureRejection(
      runtime.deactivate(
        async () => {
          events.push('persist')
          throw persistenceFailure
        },
        { onPersistFailure: 'remain-deactivated' },
      ),
    )

    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('expected aggregate deactivation failure')
    expect(failure.errors).toEqual([persistenceFailure, unsubscribeFailure, disposalFailure])
    expect(events).toEqual(['thunderbolt:unsubscribe', 'persist', 'thunderbolt:dispose'])
    expect(models?.getProvider('thunderbolt')).toBeUndefined()
    expect(active.counts).toMatchObject({ attach: 1, unsubscribe: 1, dispose: 1 })
    await expect(runtime.prompt('must not run')).rejects.toThrow('deactivated')
  })

  test('delegates abort to the harness', async () => {
    const active = createTestBinding('profile-a', 'model-a')
    const runtime = await createRuntime(active.binding)
    const events: string[] = []
    runtime.subscribe((event) => {
      events.push(event.type)
    })

    await runtime.abort()

    expect(events).toContain('abort')
  })

  test('retries post-commit binding cleanup during idempotent runtime disposal', async () => {
    const active = createTestBinding('profile-a', 'model-a', {
      disposeFailures: [new Error('old cleanup failed')],
    })
    const candidate = createTestBinding('profile-b', 'model-b', { responses: [fauxAssistantMessage('new active')] })
    const runtime = await createRuntime(active.binding)

    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction([]), { forceReplace: false }),
    ).rejects.toThrow('old cleanup failed')
    expect((await runtime.prompt('still committed?')).content).toContainEqual({ type: 'text', text: 'new active' })

    await Promise.all([runtime.dispose(), runtime.dispose()])

    expect(active.counts.dispose).toBe(2)
    expect(candidate.counts).toMatchObject({ unsubscribe: 1, dispose: 1 })
  })

  test('disposes the active binding exactly once and rejects later operations', async () => {
    const active = createTestBinding('profile-a', 'model-a')
    const candidate = createTestBinding('profile-b', 'model-b')
    const runtime = await createRuntime(active.binding)

    await Promise.all([runtime.dispose(), runtime.dispose()])
    await runtime.dispose()

    expect(active.counts).toMatchObject({ unsubscribe: 1, dispose: 1 })
    await expect(runtime.prompt('after dispose')).rejects.toThrow('disposed')
    await expect(
      runtime.switchBinding(candidate.binding, persistenceTransaction([]), { forceReplace: false }),
    ).rejects.toThrow('disposed')
    expect(candidate.counts.dispose).toBe(1)
    await expect(runtime.deactivate(async () => {}, { onPersistFailure: 'restore-binding' })).rejects.toThrow(
      'disposed',
    )
  })
})

describe('HarnessRuntime compaction', () => {
  const isSummaryRequest = (context: Context): boolean =>
    context.systemPrompt?.includes('context summarization assistant') ?? false

  /** Answer summary requests with a fixed summary and every other request with `reply`. */
  const conversation = (reply: string, summaryRequests: Context[] = []): FauxResponseStep[] =>
    Array.from({ length: 12 }, () => (context: Context) => {
      if (!isSummaryRequest(context)) return fauxAssistantMessage(reply)
      summaryRequests.push(context)
      return fauxAssistantMessage('Summary of earlier work.')
    })

  /** About 2,500 tokens, so one turn clears the 2,000-token floor for a manual compaction. */
  const longReply = 'done '.repeat(2_000)

  const statusLog = (runtime: HarnessRuntime): string[] => {
    const statuses: string[] = []
    runtime.onCompactionStatus((event, trigger) => statuses.push(`${trigger}:${event.status}`))
    return statuses
  }

  test('/compact summarizes earlier turns with the given instructions and the session keeps working', async () => {
    const summaryRequests: Context[] = []
    const active = createTestBinding('compact', 'model', { responses: conversation(longReply, summaryRequests) })
    const runtime = await createRuntime(active.binding)
    const statuses = statusLog(runtime)
    await runtime.prompt('first task')
    await runtime.prompt('second task')

    const checkpoint = await runtime.compact('keep the API decisions')

    expect(checkpoint?.summary).toContain('Summary of earlier work.')
    expect(checkpoint?.tokensBefore).toBeGreaterThan(0)
    expect(statuses).toEqual(['manual:compacting', 'manual:compacted'])
    expect(JSON.stringify(summaryRequests[0]?.messages)).toContain('keep the API decisions')
    expect((await runtime.prompt('third task')).stopReason).toBe('stop')
  })

  test('compacts automatically before a request that would fill the model window', async () => {
    const summaryRequests: Context[] = []
    const active = createTestBinding('auto', 'model', {
      contextWindow: 16_384,
      responses: conversation('y'.repeat(12_000), summaryRequests),
    })
    const runtime = await createRuntime(active.binding)
    const statuses = statusLog(runtime)

    for (const task of ['one', 'two', 'three', 'four']) {
      expect((await runtime.prompt(task)).stopReason).toBe('stop')
    }

    expect(summaryRequests.length).toBeGreaterThan(0)
    expect(statuses).toContain('automatic:compacted')
    expect(statuses).not.toContain('manual:compacting')
  })

  test('does not compact a short conversation automatically', async () => {
    const summaryRequests: Context[] = []
    const active = createTestBinding('short', 'model', { responses: conversation('done', summaryRequests) })
    const runtime = await createRuntime(active.binding)
    const statuses = statusLog(runtime)

    await runtime.prompt('one')
    await runtime.prompt('two')

    expect(summaryRequests).toEqual([])
    expect(statuses).toEqual([])
  })

  test('abort cancels a running /compact and leaves the conversation as it was', async () => {
    const summaryStarted = Promise.withResolvers<void>()
    const active = createTestBinding('cancel', 'model', {
      responses: [
        fauxAssistantMessage(longReply),
        (_context, options) => {
          summaryStarted.resolve()
          return new Promise((resolve) => {
            options?.signal?.addEventListener('abort', () =>
              resolve(fauxAssistantMessage('', { stopReason: 'aborted' })),
            )
          })
        },
        fauxAssistantMessage('still here'),
      ],
    })
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createRuntime(active.binding, session)
    const statuses = statusLog(runtime)
    await runtime.prompt('first task')
    const before = await session.getBranch()

    const compaction = runtime.compact()
    await summaryStarted.promise
    await runtime.abort()

    expect(await compaction).toBeNull()
    expect(statuses).toEqual(['manual:compacting', 'manual:cancelled'])
    expect(await session.getBranch()).toEqual(before)
    expect((await runtime.prompt('next task')).stopReason).toBe('stop')
  })

  test('dispose cancels a running /compact and waits for it before releasing the binding', async () => {
    const summaryStarted = Promise.withResolvers<void>()
    const active = createTestBinding('dispose', 'model', {
      responses: [
        fauxAssistantMessage(longReply),
        (_context, options) => {
          summaryStarted.resolve()
          return new Promise((resolve) => {
            options?.signal?.addEventListener('abort', () =>
              resolve(fauxAssistantMessage('', { stopReason: 'aborted' })),
            )
          })
        },
      ],
    })
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createRuntime(active.binding, session)
    const statuses = statusLog(runtime)
    await runtime.prompt('first task')
    const before = await session.getBranch()

    const compaction = runtime.compact()
    await summaryStarted.promise
    await runtime.dispose()

    expect(await compaction).toBeNull()
    expect(statuses).toEqual(['manual:compacting', 'manual:cancelled'])
    expect(await session.getBranch()).toEqual(before)
    await expect(runtime.compact()).rejects.toThrow('Harness runtime is disposed.')
  })

  test('abort waits for a /compact that is already writing the session before it returns', async () => {
    const active = createTestBinding('write', 'model', { responses: conversation(longReply) })
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createRuntime(active.binding, session)
    await runtime.prompt('first task')
    await runtime.prompt('second task')
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const appendCompaction = session.appendCompaction.bind(session)
    session.appendCompaction = async (...args) => {
      writeStarted.resolve()
      await releaseWrite.promise
      return appendCompaction(...args)
    }

    const compaction = runtime.compact()
    await writeStarted.promise
    let abortReturned = false
    const aborting = (async () => {
      await runtime.abort()
      abortReturned = true
    })()
    await new Promise((resolve) => setImmediate(resolve))
    expect(abortReturned).toBe(false)

    releaseWrite.resolve()
    await aborting
    // The write finished before abort returned, so a caller reopening the
    // history (ACP resume) sees the whole compaction, not part of it.
    expect((await session.getBranch()).some((entry) => entry.type === 'compaction')).toBe(true)
    await compaction
  })

  test('abort still waits for a writing /compact when the harness abort rejects', async () => {
    const active = createTestBinding('abort-fails', 'model', {
      responses: conversation(longReply),
      onAttach: (harness) => {
        harness.abort = async () => {
          throw new Error('abort failed')
        }
        return undefined
      },
    })
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createRuntime(active.binding, session)
    await runtime.prompt('first task')
    await runtime.prompt('second task')
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const appendCompaction = session.appendCompaction.bind(session)
    session.appendCompaction = async (...args) => {
      writeStarted.resolve()
      await releaseWrite.promise
      return appendCompaction(...args)
    }

    const compaction = runtime.compact()
    await writeStarted.promise
    let abortSettled = false
    const aborting = (async () => {
      try {
        await runtime.abort()
      } finally {
        abortSettled = true
      }
    })()
    await new Promise((resolve) => setImmediate(resolve))
    expect(abortSettled).toBe(false)

    releaseWrite.resolve()
    await expect(aborting).rejects.toThrow('abort failed')
    await compaction
  })

  test('abort does not wait for an operation that claims the lane after it was called', async () => {
    const abortGate = Promise.withResolvers<void>()
    const replyGate = Promise.withResolvers<void>()
    const active = createTestBinding('abort-race', 'model', {
      responses: [
        async () => {
          await replyGate.promise
          return fauxAssistantMessage('done')
        },
      ],
      onAttach: (harness) => {
        // Nothing is running yet, so the stand-in only has to stay unsettled
        // while the next turn claims the lane.
        harness.abort = async () => {
          await abortGate.promise
          return { clearedSteer: [], clearedFollowUp: [] }
        }
        return undefined
      },
    })
    const runtime = await createRuntime(active.binding)

    const aborting = runtime.abort()
    // A new turn claims the lane while the harness abort is still settling.
    const turn = runtime.prompt('next task')
    abortGate.resolve()

    await aborting
    replyGate.resolve()
    expect((await turn).stopReason).toBe('stop')
  })

  test('a failure that races the abort of a /compact is reported, not treated as a cancel', async () => {
    const active = createTestBinding('race', 'model', { responses: conversation(longReply) })
    const session = await new InMemorySessionRepo().create({})
    const runtime = await createRuntime(active.binding, session)
    const statuses = statusLog(runtime)
    await runtime.prompt('first task')
    await runtime.prompt('second task')
    const writeStarted = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    session.appendCompaction = async () => {
      writeStarted.resolve()
      await releaseWrite.promise
      throw new Error('disk full')
    }

    const compaction = runtime.compact()
    await writeStarted.promise
    const aborting = runtime.abort()
    releaseWrite.resolve()

    await expect(compaction).rejects.toThrow('disk full')
    await aborting
    expect(statuses).toEqual(['manual:compacting', 'manual:failed'])
  })

  test('abort during an automatic compaction stops the turn as aborted', async () => {
    const summaryStarted = Promise.withResolvers<void>()
    const replies: FauxResponseStep[] = Array.from({ length: 6 }, () => (context: Context, options) => {
      // Two replies stay under the 16K window's compaction threshold; a third crosses it.
      if (!isSummaryRequest(context)) return fauxAssistantMessage('y'.repeat(16_000))
      summaryStarted.resolve()
      return new Promise((resolve) => {
        options?.signal?.addEventListener('abort', () => resolve(fauxAssistantMessage('', { stopReason: 'aborted' })))
      })
    })
    const active = createTestBinding('auto-cancel', 'model', { contextWindow: 16_000, responses: replies })
    const runtime = await createRuntime(active.binding)
    const statuses = statusLog(runtime)
    await runtime.prompt('one')
    await runtime.prompt('two')

    const turn = runtime.prompt('three')
    await summaryStarted.promise
    await runtime.abort()

    expect((await turn).stopReason).toBe('aborted')
    expect(statuses).toEqual(['automatic:compacting', 'automatic:cancelled'])
  })

  test('abort before Pi starts its run still stops the turn as aborted', async () => {
    const active = createTestBinding('early-cancel', 'model', { responses: conversation('done') })
    const runtime = await createRuntime(active.binding)

    // Pi creates its run controller only after building the turn, so this
    // abort lands while harness.abort() alone would be a no-op.
    const turn = runtime.prompt('one')
    await runtime.abort()

    expect((await turn).stopReason).toBe('aborted')
  })

  test('/compact shares the prompt lane, so it cannot run during a turn', async () => {
    const release = Promise.withResolvers<void>()
    const active = createTestBinding('busy', 'model', {
      responses: [
        async () => {
          await release.promise
          return fauxAssistantMessage('done')
        },
      ],
    })
    const runtime = await createRuntime(active.binding)

    const turn = runtime.prompt('long task')
    await expect(runtime.compact()).rejects.toThrow('A harness operation is active.')
    release.resolve()
    await turn
  })

  test('/compact on an empty conversation reports that there is nothing to compact', async () => {
    const active = createTestBinding('empty', 'model')
    const runtime = await createRuntime(active.binding)

    await expect(runtime.compact()).rejects.toBeInstanceOf(NothingToCompactError)
  })

  test('a summary request that fails reports a failed compaction', async () => {
    const active = createTestBinding('fail', 'model', {
      responses: [
        fauxAssistantMessage(longReply),
        fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'provider down' }),
      ],
    })
    const runtime = await createRuntime(active.binding)
    const statuses = statusLog(runtime)
    await runtime.prompt('first task')

    await expect(runtime.compact()).rejects.toThrow('provider down')
    expect(statuses).toEqual(['manual:compacting', 'manual:failed'])
  })

  test('context usage reports the estimated next request against the model window', async () => {
    const active = createTestBinding('usage', 'model', { contextWindow: 8_000 })
    const runtime = await createRuntime(active.binding)

    const empty = await runtime.contextUsage()
    await runtime.prompt('first task')
    const after = await runtime.contextUsage()

    expect(empty.size).toBe(8_000)
    expect(after.used).toBeGreaterThan(0)
    expect(after.size).toBe(8_000)
  })
})
