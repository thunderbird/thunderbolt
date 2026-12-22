/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AgentHarnessEvent } from '@earendil-works/pi-agent-core'
import type { AssistantMessageEvent } from '@earendil-works/pi-ai'
import { Container, TUI, visibleWidth } from '@earendil-works/pi-tui'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { HarnessRuntime, ProviderRuntime, ProviderSnapshot, ProviderStatus } from '../provider-runtime/types.ts'
import { type CompactionCheckpoint, NothingToCompactError } from '../../../shared/agent-core/compaction.ts'
import { compactionCancelledText, compactionResultText } from '../agent/compaction-text.ts'
import { appVersionGateResponse } from '../update/test-fixtures.ts'
import {
  AppVersionUnsupportedError,
  detectAppVersionRejection,
  resetAppVersionRejectionForTesting,
} from '../update/version-gate.ts'
import { compactingStatusText, workingStatusText } from './render.ts'
import { assistantMessage, assistantUpdate, compactionEvents, MemoryTerminal, rendererEvents } from './test-fixtures.ts'
import { symbols } from './theme.ts'
import type { SkillLibrary, SkillSnapshot } from '../skills/library.ts'
import { Footer, formatTuiInputEcho, runTuiRepl, subscribeTuiRenderer } from './tui.ts'

test('sanitizes terminal control sequences in the displayed prompt echo', () => {
  const echo = formatTuiInputEcho(' keep\x1b]8;;https://evil.test\x07original\x1b[2J ')

  expect(echo).not.toContain('2J')
  expect(echo).not.toContain('https://evil.test')
})

const signedIn = (): ProviderStatus => 'authenticated'

const providerSnapshot = (): ProviderSnapshot => ({
  revision: 0,
  activeProviderId: 'thunderbolt',
  thunderbolt: {
    status: 'authenticated',
    defaultModelId: 'managed-default',
    models: [{ id: 'managed-default', label: 'Managed default' }],
  },
  providers: [],
})

const providerRuntime = (): ProviderRuntime => ({
  snapshot: providerSnapshot,
  manage: async () => providerSnapshot(),
  prepare: async () => {
    throw new Error('Provider preparation is not used by the TUI test.')
  },
})

const settleTuiSetup = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const tuiHarness = (overrides: Partial<HarnessRuntime> = {}) => {
  let listener: ((event: AgentHarnessEvent) => void) | undefined
  let toolCallGate: Parameters<HarnessRuntime['registerToolCallGate']>[0] | undefined
  let unsubscribes = 0
  const harness: HarnessRuntime = {
    reasoning: {
      capabilities: () => ({ efforts: [] }),
      current: () => undefined,
      set: async () => {
        throw new Error('Unsupported reasoning effort.')
      },
    },
    subscribe: (next) => {
      listener = next
      return () => {
        unsubscribes += 1
        listener = undefined
      }
    },
    registerToolCallGate: (gate) => {
      toolCallGate = gate
    },
    checkpoint: async () => undefined,
    loadHistory: async () => {},
    steer: async () => {},
    prompt: async () => assistantMessage(),
    compact: async () => null,
    onCompactionStatus: () => () => {},
    contextUsage: async () => ({ used: 0, size: 128_000 }),
    abort: async () => {},
    currentProviderId: () => 'thunderbolt',
    switchBinding: async () => {},
    deactivate: async () => {},
    dispose: async () => {},
    ...overrides,
  }
  return {
    harness,
    emit: (event: AgentHarnessEvent) => listener?.(event),
    gate: () => toolCallGate,
    unsubscribes: () => unsubscribes,
  }
}

const runHarnessTui = (
  terminal: MemoryTerminal,
  harness: HarnessRuntime,
  applySynced?: Parameters<typeof runTuiRepl>[1]['applySynced'],
): Promise<void> =>
  runTuiRepl(providerRuntime(), {
    applySynced,
    connect: async () => ({ harness, model: 'managed-default' }),
    initialPermissionMode: 'yolo',
    fullscreen: false,
    thinking: 'medium',
    terminal,
    applyOutcome: async (outcome, connectedHarness) => {
      if (outcome.kind === 'forward') await connectedHarness.prompt(outcome.text)
      return null
    },
  })

describe('TUI renderer status', () => {
  test('keeps work through protocol starts and clears it on the first real delta', () => {
    const events = rendererEvents()
    const tui = new TUI(new MemoryTerminal())
    const scrollback = new Container()
    const status = new Container()
    spyOn(tui, 'requestRender').mockImplementation(() => {})
    subscribeTuiRenderer(events.runtime, signedIn, tui, scrollback, status)

    events.emit({ type: 'agent_start' })
    expect(status.render(120).join('\n')).toContain(workingStatusText)

    const message = assistantMessage()
    events.emit({ type: 'message_start', message })
    expect(status.render(120).join('\n')).toContain(workingStatusText)

    const starts: AssistantMessageEvent[] = [
      { type: 'start', partial: message },
      { type: 'text_start', contentIndex: 0, partial: message },
      { type: 'thinking_start', contentIndex: 1, partial: message },
      { type: 'toolcall_start', contentIndex: 2, partial: message },
    ]
    for (const start of starts) events.emit(assistantUpdate(message, start))
    expect(status.children).not.toEqual([])
    expect(status.render(120).join('\n')).toContain('Reasoning')

    events.emit(
      assistantUpdate(message, { type: 'thinking_delta', contentIndex: 1, delta: 'answer', partial: message }),
    )
    expect(status.children).toEqual([])
  })

  test('clears work before tool activity is rendered', () => {
    const events = rendererEvents()
    const tui = new TUI(new MemoryTerminal())
    const status = new Container()
    spyOn(tui, 'requestRender').mockImplementation(() => {})
    subscribeTuiRenderer(events.runtime, signedIn, tui, new Container(), status)
    events.emit({ type: 'agent_start' })

    events.emit({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.ts' } })

    expect(status.children).toEqual([])
  })

  test('clears work on completion, abort, and error before any delta', () => {
    const terminalEvents: AgentHarnessEvent[] = [
      { type: 'message_end', message: assistantMessage() },
      { type: 'agent_end', messages: [] },
      { type: 'abort', clearedSteer: [], clearedFollowUp: [] },
      { type: 'turn_end', message: assistantMessage('error'), toolResults: [] },
    ]

    for (const terminalEvent of terminalEvents) {
      const events = rendererEvents()
      const tui = new TUI(new MemoryTerminal())
      const status = new Container()
      spyOn(tui, 'requestRender').mockImplementation(() => {})
      subscribeTuiRenderer(events.runtime, signedIn, tui, new Container(), status)
      events.emit({ type: 'agent_start' })

      events.emit(terminalEvent)

      expect(status.children).toEqual([])
    }
  })

  test('headlines a managed turn error from the account status', () => {
    const render = (accountStatus: ProviderStatus): string => {
      const events = rendererEvents('thunderbolt')
      const tui = new TUI(new MemoryTerminal())
      const scrollback = new Container()
      spyOn(tui, 'requestRender').mockImplementation(() => {})
      subscribeTuiRenderer(events.runtime, () => accountStatus, tui, scrollback, new Container())
      events.emit({
        type: 'turn_end',
        message: { ...assistantMessage('error'), errorMessage: '401 "Unauthorized"' },
        toolResults: [],
      })
      return scrollback.render(120).join('\n')
    }

    expect(render('authentication required')).toContain('Session expired')
    expect(render('authenticated')).not.toContain('Session expired')
    expect(render('authenticated')).toContain('401 "Unauthorized"')
  })

  test('shows a compacting status and notes an automatic compaction, then resumes the turn status', () => {
    const events = rendererEvents()
    const tui = new TUI(new MemoryTerminal())
    const scrollback = new Container()
    const status = new Container()
    spyOn(tui, 'requestRender').mockImplementation(() => {})
    const cleanup = subscribeTuiRenderer(events.runtime, signedIn, tui, scrollback, status)

    events.emit({ type: 'agent_start' })
    events.emitCompaction(compactionEvents.compacting, 'automatic')
    expect(status.render(120).join('\n')).toContain(compactingStatusText)

    events.emitCompaction(compactionEvents.compacted, 'automatic')
    expect(status.render(120).join('\n')).toContain(workingStatusText)
    expect(scrollback.render(120).join('\n')).toContain('earlier conversation was summarized')
    cleanup()
  })

  test('notes an automatic compaction that failed and resumes the turn status', () => {
    const events = rendererEvents()
    const tui = new TUI(new MemoryTerminal())
    const scrollback = new Container()
    const status = new Container()
    spyOn(tui, 'requestRender').mockImplementation(() => {})
    const cleanup = subscribeTuiRenderer(events.runtime, signedIn, tui, scrollback, status)

    events.emit({ type: 'agent_start' })
    events.emitCompaction(compactionEvents.compacting, 'automatic')
    events.emitCompaction(compactionEvents.failed, 'automatic')

    expect(status.render(120).join('\n')).toContain(workingStatusText)
    expect(scrollback.render(120).join('\n')).toContain("earlier conversation couldn't be summarized: provider down")
    cleanup()
  })

  test('leaves the result of a manual compaction to the command and clears its status', () => {
    const events = rendererEvents()
    const tui = new TUI(new MemoryTerminal())
    const scrollback = new Container()
    const status = new Container()
    spyOn(tui, 'requestRender').mockImplementation(() => {})
    const cleanup = subscribeTuiRenderer(events.runtime, signedIn, tui, scrollback, status)

    events.emitCompaction(compactionEvents.compacting, 'manual')
    expect(status.render(120).join('\n')).toContain(compactingStatusText)
    events.emitCompaction(compactionEvents.compacted, 'manual')

    expect(status.children).toEqual([])
    expect(scrollback.children).toEqual([])
    cleanup()
  })
})

describe('Footer', () => {
  test('composes identity and contextual hints on one wide line', () => {
    const footer = new Footer(
      { model: 'GLM 5.2', confidential: true, thinking: 'medium', permissionMode: 'ask' },
      () => 'idle',
    )
    const lines = footer.render(100)

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('GLM 5.2')
    expect(lines[0]).toContain('confidential')
    expect(lines[0]).toContain('thinking med')
    expect(lines[0]).toContain('permissions ask')
    expect(lines[0]).toContain('/ commands')
    expect(visibleWidth(lines[0]!)).toBe(100)
  })

  test('truncates identity and collapses to the essential narrow hint', () => {
    const footer = new Footer(
      {
        model: 'A model name much longer than the terminal',
        confidential: true,
        thinking: 'xhigh',
        permissionMode: 'ask',
      },
      () => 'active',
    )
    const line = footer.render(32)[0] ?? ''

    expect(line).toContain('enter queue')
    expect(line).toContain('esc interrupt')
    expect(visibleWidth(line)).toBe(32)
  })
})

describe('runTuiRepl', () => {
  const connectItems = [
    { id: 'account-choice', label: 'account-choice' },
    { id: 'byok-choice', label: 'byok-choice' },
  ] as const

  test('Enter during an active turn queues and renders the submitted text', async () => {
    const terminal = new MemoryTerminal()
    const promptStarted = Promise.withResolvers<void>()
    const promptFinished = Promise.withResolvers<void>()
    const events = tuiHarness({
      prompt: async () => {
        promptStarted.resolve()
        await promptFinished.promise
        return assistantMessage()
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await promptStarted.promise
    terminal.send('queued prompt')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')

    expect(terminal.writes.join('')).toContain('Queued (1)')
    expect(terminal.writes.join('')).toContain('1. queued prompt')

    promptFinished.resolve()
    await settleTuiSetup()
    terminal.send('\x04')
    await running
  })

  test('agent_end submits the first queued item through the normal input path', async () => {
    const terminal = new MemoryTerminal()
    const firstPromptFinished = Promise.withResolvers<void>()
    const secondPromptStarted = Promise.withResolvers<void>()
    const prompts: string[] = []
    const events = tuiHarness({
      prompt: async (text) => {
        prompts.push(text)
        if (prompts.length === 1) await firstPromptFinished.promise
        if (prompts.length === 2) secondPromptStarted.resolve()
        return assistantMessage()
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await settleTuiSetup()
    terminal.send('queued first')
    terminal.send('\r')
    terminal.send('queued second')
    terminal.send('\r')
    await settleTuiSetup()
    terminal.writes.length = 0

    events.emit({ type: 'agent_end', messages: [] })
    firstPromptFinished.resolve()
    await secondPromptStarted.promise
    await terminal.waitForOutput('Queued (1)')

    expect(prompts).toEqual(['first prompt', 'queued first'])
    expect(terminal.writes.join('')).toContain('Queued (1)')
    expect(terminal.writes.join('')).toContain('1. queued second')
    expect(terminal.writes.join('')).toContain(formatTuiInputEcho('queued first'))

    terminal.send('\x04')
    await running
  })

  test('Up focuses the queue and Enter steers the active turn with the selected item', async () => {
    const terminal = new MemoryTerminal()
    const promptStarted = Promise.withResolvers<void>()
    const promptFinished = Promise.withResolvers<void>()
    const steered: string[] = []
    const events = tuiHarness({
      prompt: async () => {
        promptStarted.resolve()
        await promptFinished.promise
        return assistantMessage()
      },
      steer: async (text) => {
        steered.push(text)
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await promptStarted.promise
    terminal.send('steer this')
    terminal.send('\r')
    terminal.send('leave queued')
    terminal.send('\r')
    terminal.send('draft stays')
    terminal.writes.length = 0
    terminal.send('\x1b[A')
    await terminal.waitForOutput('Queued (2)')

    const output = terminal.writes.join('')
    expect(output).toContain('> 1. steer this')
    expect(output).not.toContain('> 2. leave queued')

    terminal.send('\r')
    await terminal.waitForOutput('steering')

    expect(steered).toEqual(['steer this'])
    expect(terminal.writes.join('')).toContain('steering')

    promptFinished.resolve()
    await settleTuiSetup()
    terminal.send('\x04')
    await running
  })

  test('Backspace removes the selected queued item', async () => {
    const terminal = new MemoryTerminal()
    const promptStarted = Promise.withResolvers<void>()
    const promptFinished = Promise.withResolvers<void>()
    const events = tuiHarness({
      prompt: async () => {
        promptStarted.resolve()
        await promptFinished.promise
        return assistantMessage()
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await promptStarted.promise
    terminal.send('remove me')
    terminal.send('\r')
    terminal.send('keep me')
    terminal.send('\r')
    terminal.send('\x1b[A')
    terminal.writes.length = 0
    terminal.send('\x7f')
    await terminal.waitForOutput('Queued (1)')

    expect(terminal.writes.join('')).toContain('Queued (1)')
    expect(terminal.writes.join('')).toContain('1. keep me')
    expect(terminal.writes.join('')).not.toContain('1. remove me')

    promptFinished.resolve()
    await settleTuiSetup()
    terminal.send('\x04')
    await running
  })

  test('Escape aborts the active turn and keeps queued text until explicitly sent', async () => {
    const terminal = new MemoryTerminal()
    const firstPromptStarted = Promise.withResolvers<void>()
    const firstPromptFinished = Promise.withResolvers<void>()
    const queuedPromptStarted = Promise.withResolvers<void>()
    const prompts: string[] = []
    let abortCalls = 0
    const events = tuiHarness({
      prompt: async (text) => {
        prompts.push(text)
        if (prompts.length === 1) {
          firstPromptStarted.resolve()
          await firstPromptFinished.promise
        } else {
          queuedPromptStarted.resolve()
        }
        return assistantMessage()
      },
      abort: async () => {
        abortCalls += 1
        firstPromptFinished.resolve()
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await firstPromptStarted.promise
    terminal.send('kept prompt')
    terminal.send('\r')
    terminal.send('\x1b')
    await settleTuiSetup()

    expect(abortCalls).toBe(1)
    expect(prompts).toEqual(['first prompt'])
    terminal.send('\x1b[A')
    terminal.send('\r')
    await queuedPromptStarted.promise
    expect(prompts).toEqual(['first prompt', 'kept prompt'])

    terminal.send('\x04')
    await running
  })

  test('Escape keeps queued text even when a synced apply runs after the turn', async () => {
    const terminal = new MemoryTerminal()
    const firstPromptStarted = Promise.withResolvers<void>()
    const firstPromptFinished = Promise.withResolvers<void>()
    const prompts: string[] = []
    const events = tuiHarness({
      prompt: async (text) => {
        prompts.push(text)
        firstPromptStarted.resolve()
        await firstPromptFinished.promise
        return assistantMessage()
      },
      abort: async () => {
        firstPromptFinished.resolve()
      },
    })
    const running = runHarnessTui(terminal, events.harness, async () => null)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await firstPromptStarted.promise
    terminal.send('kept prompt')
    terminal.send('\r')
    terminal.send('\x1b')
    await settleTuiSetup()
    await settleTuiSetup()

    expect(prompts).toEqual(['first prompt'])
    terminal.send('\x04')
    await running
  })

  test('send now keeps a queued item when the active turn was just aborted', async () => {
    const terminal = new MemoryTerminal()
    const firstPromptStarted = Promise.withResolvers<void>()
    const firstPromptFinished = Promise.withResolvers<void>()
    const queuedPromptStarted = Promise.withResolvers<string>()
    const prompts: string[] = []
    const steered: string[] = []
    const events = tuiHarness({
      prompt: async (text) => {
        prompts.push(text)
        if (prompts.length === 1) {
          firstPromptStarted.resolve()
          await firstPromptFinished.promise
        } else {
          queuedPromptStarted.resolve(text)
        }
        return assistantMessage()
      },
      abort: async () => {
        firstPromptFinished.resolve()
      },
      steer: async (text) => {
        steered.push(text)
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await firstPromptStarted.promise
    terminal.send('kept prompt')
    terminal.send('\r')
    terminal.send('\x1b')
    terminal.send('\x1b[A')
    terminal.send('\r')
    await settleTuiSetup()
    terminal.send('\r')
    const queuedPrompt = await queuedPromptStarted.promise

    terminal.send('\x04')
    await running

    expect(steered).toEqual([])
    expect(queuedPrompt).toBe('kept prompt')
  })

  test('send now keeps a queued item and renders a steering failure', async () => {
    const terminal = new MemoryTerminal()
    const promptStarted = Promise.withResolvers<void>()
    const promptFinished = Promise.withResolvers<void>()
    const events = tuiHarness({
      prompt: async () => {
        promptStarted.resolve()
        await promptFinished.promise
        return assistantMessage()
      },
      steer: async () => {
        throw new Error('steer failed')
      },
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('first prompt')
    terminal.send('\r')
    await promptStarted.promise
    terminal.send('keep after failure')
    terminal.send('\r')
    terminal.send('\x1b[A')
    terminal.writes.length = 0
    terminal.send('\r')
    await terminal.waitForOutput('steer failed')
    const output = terminal.writes.join('')

    promptFinished.resolve()
    await settleTuiSetup()
    terminal.send('\x04')
    await running

    expect(output).toContain('Queued (1)')
    expect(output).toContain('1. keep after failure')
    expect(output).toContain('steer failed')
    expect(output).not.toContain('[steering]')
  })

  /** A harness whose `/compact` waits until released, recording every prompt and steer. */
  const compactingHarness = (finish: () => Promise<void>) => {
    const compactStarted = Promise.withResolvers<void>()
    const promptStarted = Promise.withResolvers<string>()
    const steered: string[] = []
    const events = tuiHarness({
      compact: async () => {
        compactStarted.resolve()
        await finish()
        return { version: 1, summary: 'summary', tokensBefore: 50_000, contextTokens: 5_000, retainedTail: [] }
      },
      prompt: async (text) => {
        promptStarted.resolve(text)
        return assistantMessage()
      },
      steer: async (text) => {
        steered.push(text)
      },
    })
    return { events, compactStarted, promptStarted, steered }
  }

  test('text queued during /compact is sent once the compaction ends', async () => {
    const terminal = new MemoryTerminal()
    const release = Promise.withResolvers<void>()
    const { events, compactStarted, promptStarted, steered } = compactingHarness(() => release.promise)
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    terminal.send('next task')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')
    release.resolve()

    expect(await promptStarted.promise).toBe('next task')
    expect(steered).toEqual([])
    await terminal.waitForOutput(compactionResultText({ tokensBefore: 50_000, contextTokens: 5_000 }))
    terminal.send('\x04')
    await running
  })

  test('a cancelled /compact reports that the conversation is unchanged', async () => {
    const terminal = new MemoryTerminal()
    const running = runHarnessTui(terminal, tuiHarness({ compact: async () => null }).harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await terminal.waitForOutput(compactionCancelledText)

    terminal.send('\x04')
    await running
  })

  /** A harness whose `/compact` settles only when Esc aborts it, the way the real runtime does. */
  const abortableCompactHarness = (onAbort: () => Promise<CompactionCheckpoint | null>) => {
    const compactStarted = Promise.withResolvers<void>()
    const aborted = Promise.withResolvers<void>()
    const prompts: string[] = []
    const events = tuiHarness({
      compact: async () => {
        compactStarted.resolve()
        await aborted.promise
        return onAbort()
      },
      abort: async () => {
        aborted.resolve()
      },
      prompt: async (text) => {
        prompts.push(text)
        return assistantMessage()
      },
    })
    return { events, compactStarted, prompts }
  }

  test('Esc cancels a running /compact and keeps the queued text', async () => {
    const terminal = new MemoryTerminal()
    const { events, compactStarted, prompts } = abortableCompactHarness(async () => null)
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    terminal.send('kept prompt')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')
    terminal.send('\x1b')
    await terminal.waitForOutput(compactionCancelledText)

    expect(prompts).toEqual([])
    expect(terminal.writes.join('')).toContain('1. kept prompt')
    terminal.send('\x04')
    await running
  })

  test('a /compact failure that races Esc is shown rather than dropped', async () => {
    const terminal = new MemoryTerminal()
    const { events, compactStarted } = abortableCompactHarness(async () => {
      throw new Error('Could not restore the compacted session')
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    terminal.send('\x1b')
    await terminal.waitForOutput('Could not restore the compacted session')

    expect(terminal.writes.join('')).toContain(`${symbols.fail} Could not restore the compacted session`)
    expect(terminal.writes.join('')).not.toContain(compactionCancelledText)
    terminal.send('\x04')
    await running
  })

  test('send now during /compact keeps the item instead of steering, then sends it when the compaction ends', async () => {
    const terminal = new MemoryTerminal()
    const release = Promise.withResolvers<void>()
    const { events, compactStarted, promptStarted, steered } = compactingHarness(() => release.promise)
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    terminal.send('next task')
    terminal.send('\r')
    terminal.send('\x1b[A')
    terminal.send('\r')
    await settleTuiSetup()

    expect(steered).toEqual([])
    expect(terminal.writes.join('')).not.toContain('[steering]')
    release.resolve()
    expect(await promptStarted.promise).toBe('next task')
    terminal.send('\x04')
    await running
  })

  test('text queued during a /compact with nothing to compact is still sent', async () => {
    const terminal = new MemoryTerminal()
    const release = Promise.withResolvers<void>()
    const { events, compactStarted, promptStarted } = compactingHarness(async () => {
      await release.promise
      throw new NothingToCompactError()
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    terminal.send('next task')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')
    release.resolve()

    expect(await promptStarted.promise).toBe('next task')
    await terminal.waitForOutput('Nothing to compact yet')
    terminal.send('\x04')
    await running
  })

  test('/compact with nothing to compact shows a status line, not an error', async () => {
    const terminal = new MemoryTerminal()
    const { events, compactStarted } = compactingHarness(async () => {
      throw new NothingToCompactError()
    })
    const running = runHarnessTui(terminal, events.harness)
    await settleTuiSetup()

    terminal.send('/compact')
    terminal.send('\r')
    await compactStarted.promise
    await terminal.waitForOutput(`${symbols.compacted} Nothing to compact yet`)

    expect(terminal.writes.join('')).not.toContain(`${symbols.fail} Nothing to compact yet`)
    terminal.send('\x04')
    await running
  })

  /**
   * Runs a TUI whose provider goes away on `deactivate`. Like the real runtime,
   * forwarding text once no provider is left fails with "Harness runtime is deactivated".
   */
  const runDeactivatingTui = (
    terminal: MemoryTerminal,
    runtime: ProviderRuntime,
    initialProviderId: string,
    beforeDeactivate: () => Promise<void> = async () => {},
  ) => {
    const applied: string[] = []
    const deactivated = Promise.withResolvers<void>()
    let providerId: string | null = initialProviderId
    const running = runTuiRepl(runtime, {
      connect: async () => ({
        harness: tuiHarness({ currentProviderId: () => providerId }).harness,
        model: 'managed-default',
      }),
      initialPermissionMode: 'yolo',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async (outcome) => {
        applied.push(outcome.kind)
        if (outcome.kind === 'forward' && providerId === null) throw new Error('Harness runtime is deactivated.')
        if (outcome.kind === 'deactivate') {
          await beforeDeactivate()
          providerId = null
          deactivated.resolve()
        }
        return null
      },
    })
    return { running, applied, deactivated: deactivated.promise }
  }

  /** Lets a drained queue item, had there been one, reach `applyOutcome` and fail. */
  const settleDrain = async (): Promise<void> => {
    await settleTuiSetup()
    await settleTuiSetup()
  }

  test('text queued during /logout stays queued once no provider is left to send it to', async () => {
    const terminal = new MemoryTerminal()
    const logoutStarted = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const { running, applied, deactivated } = runDeactivatingTui(
      terminal,
      {
        ...providerRuntime(),
        manage: async (command) => {
          if (command.type === 'logout') {
            logoutStarted.resolve()
            await release.promise
          }
          return providerSnapshot()
        },
      },
      'thunderbolt',
    )
    await settleTuiSetup()

    terminal.send('/logout')
    terminal.send('\r')
    await terminal.waitForOutput('Leave data on device')
    terminal.send('\r')
    await logoutStarted.promise
    terminal.send('next task')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')
    release.resolve()
    await deactivated
    await settleDrain()

    expect(applied).toEqual(['deactivate'])
    expect(terminal.writes.join('')).not.toContain('Harness runtime is deactivated')
    terminal.send('\x04')
    await running
  })

  test('text queued while /providers removes the active profile stays queued', async () => {
    const terminal = new MemoryTerminal()
    const removing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const snapshot = (): ProviderSnapshot => ({
      ...providerSnapshot(),
      activeProviderId: 'byok-active',
      providers: [
        { id: 'byok-active', label: 'Active key', provider: 'openai', status: 'authenticated', defaultModel: 'gpt-5' },
      ],
    })
    const { running, applied, deactivated } = runDeactivatingTui(
      terminal,
      { ...providerRuntime(), snapshot },
      'byok-active',
      async () => {
        removing.resolve()
        await release.promise
      },
    )
    await settleTuiSetup()

    terminal.send('/providers')
    terminal.send('\r')
    await terminal.waitForOutput('Active key')
    terminal.send('\x1b[B')
    terminal.send('\r')
    await terminal.waitForOutput('Remove provider')
    terminal.send('\x1b[B')
    terminal.send('\x1b[B')
    terminal.send('\r')
    await removing.promise
    terminal.send('next task')
    terminal.send('\r')
    await terminal.waitForOutput('Queued (1)')
    release.resolve()
    await deactivated
    await settleDrain()

    expect(applied).toEqual(['deactivate'])
    expect(terminal.writes.join('')).not.toContain('Harness runtime is deactivated')
    terminal.send('\x04')
    await running
  })

  test.each(['high', 'none', undefined] as const)(
    'shows effective effort on connection and after switching to %s',
    async (nextEffort) => {
      const terminal = new MemoryTerminal()
      let effort: 'low' | 'high' | 'none' | undefined = 'low'
      const events = tuiHarness({
        reasoning: {
          capabilities: () => ({ efforts: ['none', 'low', 'high'] }),
          current: () => effort,
          set: async () => {},
        },
      })
      const running = runTuiRepl(providerRuntime(), {
        connect: async () => ({ harness: events.harness, model: 'managed-default' }),
        initialPermissionMode: 'yolo',
        fullscreen: false,
        thinking: 'medium',
        terminal,
        applyOutcome: async () => {
          effort = nextEffort
          return { providerId: 'thunderbolt', model: 'changed-model' }
        },
      })
      await terminal.waitForOutput('thinking low')
      terminal.send('switch')
      terminal.send('\r')
      await terminal.waitForOutput(`thinking ${nextEffort === 'high' ? 'high' : 'off'}`)
      terminal.send('\x04')
      await running
    },
  )

  test('runs provider selection before harness creation, then enables the connected editor and footer', async () => {
    const terminal = new MemoryTerminal()
    const pickerReady = Promise.withResolvers<void>()
    const selected = Promise.withResolvers<string | null>()
    const connected = Promise.withResolvers<void>()
    const prompted = Promise.withResolvers<string>()
    let harnessCreated = false
    const model = providerSnapshot().thunderbolt.models?.[0]
    if (model === undefined) throw new Error('The TUI test requires a managed model.')

    const running = runTuiRepl(providerRuntime(), {
      connect: async (io) => {
        const choice = io.choose('First run', connectItems)
        pickerReady.resolve()
        selected.resolve(await choice)
        const events = tuiHarness({
          prompt: async (text) => {
            prompted.resolve(text)
            return assistantMessage()
          },
        })
        harnessCreated = true
        connected.resolve()
        return { harness: events.harness, model: model.id }
      },
      initialPermissionMode: 'yolo',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async (outcome, harness) => {
        if (outcome.kind === 'forward') await harness.prompt(outcome.text)
        return null
      },
    })

    await pickerReady.promise
    await settleTuiSetup()
    expect(harnessCreated).toBeFalse()
    expect(terminal.writes.join('')).toContain(connectItems[0].id)
    expect(terminal.writes.join('')).toContain(connectItems[1].id)

    terminal.send('\r')
    await expect(selected.promise).resolves.toBe(connectItems[0].id)
    await connected.promise
    await settleTuiSetup()
    expect(terminal.writes.join('')).toContain(model.label)
    terminal.send('hello')
    terminal.send('\r')
    await expect(prompted.promise).resolves.toBe('hello')

    terminal.send('\x04')
    await running
  })

  test('Escape and Ctrl+C abort provider connection, tear down the TUI, and preserve the cancellation error', async () => {
    for (const input of ['\x1b', '\x03']) {
      const terminal = new MemoryTerminal()
      const pickerReady = Promise.withResolvers<void>()
      const events = tuiHarness()
      const cancellationMessage = 'Provider setup was cancelled before a provider was selected.'
      const running = runTuiRepl(providerRuntime(), {
        connect: async (io, signal) => {
          const choice = io.choose('First run', connectItems)
          pickerReady.resolve()
          await choice
          expect(signal.reason).toMatchObject({ message: cancellationMessage })
          return { harness: events.harness, model: 'managed-default' }
        },
        initialPermissionMode: 'yolo',
        fullscreen: false,
        thinking: 'medium',
        terminal,
        applyOutcome: async () => null,
      })

      await pickerReady.promise
      terminal.send(input)

      await expect(running).rejects.toThrow(cancellationMessage)
      expect(events.unsubscribes()).toBe(0)
      expect(terminal.stopCount).toBe(1)
    }
  })

  describe('backend version rejection', () => {
    afterEach(resetAppVersionRejectionForTesting)

    test('a rejected turn tears the TUI down and hands the rejection to the caller', async () => {
      const terminal = new MemoryTerminal()
      const events = tuiHarness({
        prompt: async () => {
          await detectAppVersionRejection(appVersionGateResponse('9.0.0'))
          return assistantMessage('error')
        },
      })
      const running = runHarnessTui(terminal, events.harness)
      await settleTuiSetup()

      terminal.send('hello')
      terminal.send('\r')

      await expect(running).rejects.toBeInstanceOf(AppVersionUnsupportedError)
      expect(terminal.stopCount).toBe(1)
    })

    test('a rejected connection leaves the explanation to the caller instead of rendering it twice', async () => {
      const terminal = new MemoryTerminal()
      const rejection = new AppVersionUnsupportedError('9.0.0')
      const running = runTuiRepl(providerRuntime(), {
        connect: async () => {
          throw rejection
        },
        initialPermissionMode: 'yolo',
        fullscreen: false,
        thinking: 'medium',
        terminal,
        applyOutcome: async () => null,
      })

      await expect(running).rejects.toBe(rejection)
      expect(terminal.writes.join('')).not.toContain('out of date')
      expect(terminal.stopCount).toBe(1)
    })
  })

  test('defaults to the main buffer, clears the screen, and tears down its renderer', async () => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'yolo',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => null,
    })
    await settleTuiSetup()
    events.emit({ type: 'agent_start' })
    terminal.send('\x04')

    await running

    expect(terminal.writes).toContain('\x1b[2J\x1b[H')
    expect(terminal.writes.some((write) => write.includes('1049'))).toBeFalse()
    expect(events.unsubscribes()).toBe(1)
  })

  test('fullscreen owns the alternate screen for the TUI lifetime', async () => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'yolo',
      fullscreen: true,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => null,
    })
    await settleTuiSetup()
    terminal.send('\x04')

    await running

    expect(terminal.writes.filter((write) => write.includes('1049'))).toEqual([
      '\x1b[?1049h\x1b[2J\x1b[H',
      '\x1b[?1049l',
    ])
  })

  test('Escape cancels a pending permission prompt without exiting the TUI', async () => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const gateStarted = Promise.withResolvers<void>()
    let gateResult: ReturnType<NonNullable<ReturnType<typeof events.gate>>> | undefined
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'ask',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => {
        const gate = events.gate()
        if (!gate) throw new Error('Permission gate was not installed.')
        gateResult = gate({ type: 'tool_call', toolCallId: 'tool-1', toolName: 'bash', input: { command: 'pwd' } })
        gateStarted.resolve()
        await gateResult
        return null
      },
    })
    await settleTuiSetup()
    terminal.send('run a tool')
    terminal.send('\r')
    await gateStarted.promise

    terminal.send('\x1b')
    await expect(gateResult).resolves.toEqual({ block: true, reason: 'User denied bash' })

    terminal.send('\x04')
    await running
  })

  test('first Ctrl+C arms the footer and the second exits', async () => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'yolo',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => null,
    })
    await settleTuiSetup()

    terminal.send('\x03')
    await Promise.resolve()
    expect(events.unsubscribes()).toBe(0)
    terminal.send('\x03')

    await running
  })

  describe('double Esc clears the editor', () => {
    /** Starts the TUI on a harness that records each submitted prompt's text. */
    const runPromptCapture = (terminal: MemoryTerminal) => {
      const prompts: string[] = []
      const events = tuiHarness({
        prompt: async (text) => {
          prompts.push(text)
          return assistantMessage()
        },
      })
      return { prompts, running: runHarnessTui(terminal, events.harness) }
    }

    /** Presses Enter and waits for the TUI to settle, so the submitted prompt is recorded. */
    const submit = async (terminal: MemoryTerminal): Promise<void> => {
      terminal.send('\r')
      await settleTuiSetup()
    }

    test('first Esc arms the footer, the second clears the draft and Up recalls it', async () => {
      const terminal = new MemoryTerminal()
      const { prompts, running } = runPromptCapture(terminal)
      await settleTuiSetup()

      terminal.send('draft')
      terminal.send('\x1b')
      await terminal.waitForOutput('esc again to clear')
      terminal.send('\x1b')
      terminal.send('fresh')
      await submit(terminal)
      expect(prompts).toEqual(['fresh'])

      terminal.send('\x1b[A')
      terminal.send('\x1b[A')
      await submit(terminal)
      expect(prompts).toEqual(['fresh', 'draft'])

      terminal.send('\x04')
      await running
    })

    test('a single Esc, or typing between presses, keeps the draft', async () => {
      const terminal = new MemoryTerminal()
      const { prompts, running } = runPromptCapture(terminal)
      await settleTuiSetup()

      terminal.send('keep')
      terminal.send('\x1b')
      terminal.send('s')
      terminal.send('\x1b')
      await submit(terminal)
      expect(prompts).toEqual(['keeps'])

      terminal.send('\x04')
      await running
    })
  })

  test.each([
    ['legacy BackTab', ['\x1b[Z']],
    ['Kitty Shift+Tab press', ['\x1b[9;2u']],
    ['Kitty Shift+Tab press and release', ['\x1b[9;2u', '\x1b[9;2:3u']],
    ['Kitty Shift+Tab press, repeat, and release', ['\x1b[9;2u', '\x1b[9;2:2u', '\x1b[9;2:3u']],
  ])('%s advances the permission mode exactly once', async (_label, input) => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const gateResult = Promise.withResolvers<unknown>()
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'ask',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => {
        const gate = events.gate()
        if (!gate) throw new Error('Permission gate was not installed.')
        gateResult.resolve(
          await gate({ type: 'tool_call', toolCallId: 'tool-1', toolName: 'write', input: { path: 'a.ts' } }),
        )
        return null
      },
    })
    await settleTuiSetup()

    for (const data of input) terminal.send(data)
    terminal.send('edit a file')
    terminal.send('\r')
    await expect(gateResult.promise).resolves.toBeUndefined()
    terminal.send('\x04')
    await running
  })

  test('/permissions opens a SelectList with every mode and applies its selection', async () => {
    const terminal = new MemoryTerminal()
    const events = tuiHarness()
    const permissionApplied = Promise.withResolvers<void>()
    const gateResult = Promise.withResolvers<unknown>()
    let applyCount = 0
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: events.harness, model: 'managed-default' }),
      initialPermissionMode: 'ask',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => {
        applyCount += 1
        if (applyCount === 1) {
          permissionApplied.resolve()
          return null
        }
        const gate = events.gate()
        if (!gate) throw new Error('Permission gate was not installed.')
        gateResult.resolve(
          await gate({ type: 'tool_call', toolCallId: 'tool-1', toolName: 'bash', input: { command: 'pwd' } }),
        )
        return null
      },
    })
    await settleTuiSetup()
    terminal.send('/permissions')
    terminal.send('\r')
    await Promise.resolve()

    terminal.send('\x1b[B')
    terminal.send('\x1b[B')
    terminal.send('\r')
    await permissionApplied.promise
    await Promise.resolve()

    terminal.send('run a command')
    terminal.send('\r')
    await expect(gateResult.promise).resolves.toEqual({ block: true, reason: expect.stringContaining('read-only') })

    terminal.send('\x04')
    await running
  })
})

describe('TUI skills menu', () => {
  const fakeLibrary = (initial: SkillSnapshot) => {
    const listeners = new Set<(snapshot: SkillSnapshot) => void>()
    const library: SkillLibrary = {
      current: () => initial,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
      watch: async () => {},
      stop: () => {},
    }
    return {
      library,
      publish: (snapshot: SkillSnapshot) => listeners.forEach((listener) => listener(snapshot)),
      listeners,
    }
  }

  const startTui = (terminal: MemoryTerminal, library: SkillLibrary) =>
    runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: tuiHarness().harness, model: 'managed-default', skills: library }),
      initialPermissionMode: 'yolo',
      fullscreen: false,
      thinking: 'medium',
      terminal,
      applyOutcome: async () => null,
    })

  test('offers the skills known at connect', async () => {
    const terminal = new MemoryTerminal()
    const { library } = fakeLibrary({
      skills: [{ name: 'alphareview', description: 'Reviews the alpha', instruction: 'x' }],
      shadowed: [],
    })
    const running = startTui(terminal, library)
    await settleTuiSetup()

    terminal.send('/alpha')
    await terminal.waitForOutput('Reviews the alpha')

    terminal.send('\x1b')
    terminal.send('\x04')
    await running
  })

  test('offers a skill created after connect without a restart', async () => {
    const terminal = new MemoryTerminal()
    const { library, publish } = fakeLibrary({ skills: [], shadowed: [] })
    const running = startTui(terminal, library)
    await settleTuiSetup()

    publish({ skills: [{ name: 'zetaship', description: 'Ships the zeta', instruction: 'x' }], shadowed: [] })
    terminal.send('/zeta')
    await terminal.waitForOutput('Ships the zeta')

    terminal.send('\x1b')
    terminal.send('\x04')
    await running
  })

  test('labels the built-in that wins a name clash', async () => {
    const terminal = new MemoryTerminal()
    const { library } = fakeLibrary({
      skills: [{ name: 'sync', description: 'mine', instruction: 'x' }],
      shadowed: ['sync'],
    })
    const running = startTui(terminal, library)
    await settleTuiSetup()

    terminal.send('/syn')
    await terminal.waitForOutput('built-in wins')

    terminal.send('\x1b')
    terminal.send('\x04')
    await running
  })

  test('unsubscribes from the library when the session ends', async () => {
    const terminal = new MemoryTerminal()
    const { library, listeners } = fakeLibrary({ skills: [], shadowed: [] })
    const running = startTui(terminal, library)
    await settleTuiSetup()
    expect(listeners.size).toBe(1)

    terminal.send('\x04')
    await running

    expect(listeners.size).toBe(0)
  })
})

describe('TUI synced settings', () => {
  const waitUntil = async (condition: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await settleTuiSetup()
    expect(condition()).toBe(true)
  }

  const start = (
    terminal: MemoryTerminal,
    options: {
      applySynced: () => Promise<{ providerId: string; model?: string } | null>
      applyOutcome?: Parameters<typeof runTuiRepl>[1]['applyOutcome']
      harness?: HarnessRuntime
    },
  ) => {
    const listeners = new Set<(snapshot: { selectedModel: string | null }) => void>()
    const settings = {
      subscribe: (listener: (snapshot: { selectedModel: string | null }) => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      },
    }
    const running = runTuiRepl(providerRuntime(), {
      connect: async () => ({ harness: options.harness ?? tuiHarness().harness, model: 'managed-default', settings }),
      initialPermissionMode: 'yolo',
      fullscreen: false,
      terminal,
      applyOutcome: options.applyOutcome ?? (async () => null),
      applySynced: options.applySynced,
    })
    return { running, listeners, change: () => listeners.forEach((listener) => listener({ selectedModel: null })) }
  }

  const effortHarness = (initial: 'low' | 'high') => {
    let effort: 'low' | 'high' = initial
    const events = tuiHarness({
      reasoning: {
        capabilities: () => ({ efforts: ['low', 'high'] }),
        current: () => effort,
        set: async () => {},
      },
    })
    return { harness: events.harness, setEffort: (next: 'low' | 'high') => void (effort = next) }
  }

  test('applies what the account holds at connect and the footer follows', async () => {
    const terminal = new MemoryTerminal()
    const { harness, setEffort } = effortHarness('low')
    const { running } = start(terminal, {
      harness,
      applySynced: async () => {
        setEffort('high')
        return null
      },
    })

    await terminal.waitForOutput('thinking high')

    terminal.send('\x04')
    await running
  })

  test('applies a synced change when idle, and subscribes only while the session runs', async () => {
    const terminal = new MemoryTerminal()
    const { harness, setEffort } = effortHarness('low')
    let calls = 0
    const { running, listeners, change } = start(terminal, {
      harness,
      applySynced: async () => {
        calls += 1
        if (calls === 2) setEffort('high')
        return null
      },
    })
    await waitUntil(() => calls === 1)
    expect(listeners.size).toBe(1)

    change()
    await terminal.waitForOutput('thinking high')
    expect(calls).toBe(2)

    terminal.send('\x04')
    await running
    expect(listeners.size).toBe(0)
  })

  test('defers a synced change while a turn runs and applies it when the turn ends', async () => {
    const terminal = new MemoryTerminal()
    let calls = 0
    const turn = Promise.withResolvers<void>()
    const { running, change } = start(terminal, {
      applySynced: async () => {
        calls += 1
        return null
      },
      applyOutcome: async (outcome) => {
        if (outcome.kind === 'forward') await turn.promise
        return null
      },
    })
    await waitUntil(() => calls === 1)

    terminal.send('hello')
    terminal.send('\r')
    await terminal.waitForOutput('hello')
    change()
    await settleTuiSetup()
    expect(calls).toBe(1)

    turn.resolve()
    await waitUntil(() => calls === 2)
    await settleTuiSetup()
    expect(calls).toBe(2)

    terminal.send('\x04')
    await running
  })

  test('applies a change that arrived mid-turn before the next queued prompt starts', async () => {
    const terminal = new MemoryTerminal()
    const turn = Promise.withResolvers<void>()
    const order: string[] = []
    const events = tuiHarness()
    const { running, change } = start(terminal, {
      harness: events.harness,
      applySynced: async () => {
        order.push('synced')
        return null
      },
      applyOutcome: async (outcome) => {
        if (outcome.kind !== 'forward') return null
        order.push(`prompt:${outcome.text}`)
        if (outcome.text === 'first') await turn.promise
        return null
      },
    })
    await waitUntil(() => order.length === 1)

    terminal.send('first')
    terminal.send('\r')
    await waitUntil(() => order.includes('prompt:first'))
    terminal.send('second')
    terminal.send('\r')
    await terminal.waitForOutput('[queued]')
    change()
    await settleTuiSetup()

    events.emit({ type: 'agent_end', messages: [] })
    turn.resolve()
    await waitUntil(() => order.includes('prompt:second'))
    expect(order.slice(0, 4)).toEqual(['synced', 'prompt:first', 'synced', 'prompt:second'])

    terminal.send('\x04')
    await running
  })

  test('never sends text kept after Escape, however many synced changes follow', async () => {
    const terminal = new MemoryTerminal()
    const turn = Promise.withResolvers<void>()
    const order: string[] = []
    const events = tuiHarness({ abort: async () => turn.resolve() })
    const { running, change } = start(terminal, {
      harness: events.harness,
      applySynced: async () => {
        order.push('synced')
        return null
      },
      applyOutcome: async (outcome) => {
        if (outcome.kind !== 'forward') return null
        order.push(`prompt:${outcome.text}`)
        if (outcome.text === 'first') await turn.promise
        return null
      },
    })
    await waitUntil(() => order.length === 1)

    terminal.send('first')
    terminal.send('\r')
    await waitUntil(() => order.includes('prompt:first'))
    terminal.send('kept')
    terminal.send('\r')
    await terminal.waitForOutput('[queued]')
    terminal.send('\x1b')
    await waitUntil(() => order.length === 3)

    change()
    await waitUntil(() => order.length === 4)
    change()
    await waitUntil(() => order.length === 5)
    await settleTuiSetup()
    expect(order).toEqual(['synced', 'prompt:first', 'synced', 'synced', 'synced'])

    terminal.send('\x04')
    await running
  })

  test('says which model the account switched the session to', async () => {
    const terminal = new MemoryTerminal()
    let calls = 0
    const { running } = start(terminal, {
      applySynced: async () => {
        calls += 1
        return calls === 1 ? { providerId: 'thunderbolt', model: 'managed-default' } : null
      },
    })

    await terminal.waitForOutput('(from your account)')

    terminal.send('\x04')
    await running
  })

  test('queues a prompt sent while a synced apply runs and sends it afterwards', async () => {
    const terminal = new MemoryTerminal()
    const prompts: string[] = []
    const apply = Promise.withResolvers<void>()
    let calls = 0
    const { running } = start(terminal, {
      applySynced: async () => {
        calls += 1
        if (calls === 1) await apply.promise
        return null
      },
      applyOutcome: async (outcome) => {
        if (outcome.kind === 'forward') prompts.push(outcome.text)
        return null
      },
    })
    await waitUntil(() => calls === 1)

    terminal.send('hi there')
    terminal.send('\r')
    await terminal.waitForOutput('[queued]')
    expect(prompts).toEqual([])

    apply.resolve()
    await waitUntil(() => prompts.length === 1)
    expect(prompts).toEqual(['hi there'])

    terminal.send('\x04')
    await running
  })
})
