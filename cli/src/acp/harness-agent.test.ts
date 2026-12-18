/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Drives the built-in ACP agent through a real in-memory ACP connection pair —
 * a {@link ClientSideConnection} talking to an {@link AgentSideConnection} over
 * two linked byte streams — backed by a fake harness so the full
 * initialize → newSession → prompt round-trip runs with no API key. Asserts the
 * harness run events stream out as ACP `session/update`s, the tool-permission
 * request round-trips to the client, and `session/cancel` yields `cancelled`.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSideConnection, ClientSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import type {
  Client,
  ClientCapabilities,
  RequestPermissionRequest,
  SessionNotification,
  Stream,
} from '@agentclientprotocol/sdk'
import type {
  AgentHarnessEvent,
  Session as PiSession,
  ToolCallEvent,
  ToolCallResult,
} from '@earendil-works/pi-agent-core'
import type { CompactionCheckpoint } from '../../../shared/agent-core/compaction.ts'
import { createAssistantMessageEventStream, type ProviderStreams } from '@earendil-works/pi-ai'
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { buildWireSkillsMeta, skillsCapabilityMeta, type SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { NothingToCompactError } from '../../../shared/agent-core/compaction.ts'
import { createHarnessAgent, resolveTrustedWorkspace, serveCommands } from './harness-agent.ts'
import type { BuildServeHarness } from './harness-agent.ts'
import { createSessionStore } from './session-store.ts'
import type { SessionStore } from './session-store.ts'
import type { ReasoningEffort } from '../../../shared/reasoning-effort.ts'
import { createHarnessRuntime } from '../agent/harness.ts'
import type { CommandSyntaxServeConfig } from '../agent/types.ts'
import type {
  CompactionEvent,
  CompactionStatusListener,
  CompactionTrigger,
  PreparedPiBinding,
  ProviderRuntime,
} from '../provider-runtime/types.ts'
import {
  assistantMessage,
  controlledAgent,
  fakeHarness,
  fakeStore,
  preparedBinding,
  providerRuntime,
} from './test-fixtures.ts'

const captureRejection = async (operation: unknown): Promise<Error> => {
  try {
    await operation
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected operation to reject.')
}

const selection = { providerId: 'selected-profile', model: 'selected-model' }
const config: CommandSyntaxServeConfig = {
  cwd: process.cwd(),
  yolo: false,
  thinking: 'medium',
  selection,
}

/** Wire a client and the built-in agent together over an in-memory ndjson pipe
 *  pair, returning the client connection plus the buffers the client records. */
/** Resolve with the first update of `kind` the client has received, yielding to the event loop until it arrives. */
const waitForUpdate = async (
  updates: SessionNotification[],
  kind: SessionNotification['update']['sessionUpdate'],
): Promise<SessionNotification> => {
  const found = updates.find((update) => update.update.sessionUpdate === kind)
  if (found) return found
  await new Promise((resolve) => setTimeout(resolve, 0))
  return waitForUpdate(updates, kind)
}

const connectPair = (
  buildServeHarness: BuildServeHarness,
  store: SessionStore = fakeStore(),
  permissionOptionId: 'allow-once' | 'allow-always' | 'reject-once' = 'allow-once',
  runtime: ProviderRuntime = providerRuntime(),
) => {
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
  const agentStream: Stream = ndJsonStream(agentToClient.writable, clientToAgent.readable)
  const clientStream: Stream = ndJsonStream(clientToAgent.writable, agentToClient.readable)

  new AgentSideConnection((conn) => createHarnessAgent(conn, config, store, runtime, buildServeHarness), agentStream)

  const updates: SessionNotification[] = []
  const permissions: RequestPermissionRequest[] = []
  const handler: Client = {
    sessionUpdate: async (params) => {
      updates.push(params)
    },
    requestPermission: async (params) => {
      permissions.push(params)
      return { outcome: { outcome: 'selected', optionId: permissionOptionId } }
    },
  }
  const client = new ClientSideConnection(() => handler, clientStream)
  return { client, updates, permissions }
}

/** Run the real harness with fixed token counts instead of the faux provider's estimates. */
const connectModel = async (streamSimple: ProviderStreams['streamSimple']) => {
  const faux = fauxProvider()
  const runtime = providerRuntime(async () => ({
    ...preparedBinding('faux'),
    providerId: faux.provider.id,
    piModel: faux.getModel(),
    install: (models) => models.setProvider({ ...faux.provider, streamSimple }),
  }))
  const { client, updates } = connectPair(createHarnessRuntime, fakeStore(), 'allow-once', runtime)
  await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
  const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })
  return { client, sessionId, updates }
}

const restoreSpies: (() => void)[] = []
beforeAll(() => {
  const consoleError = spyOn(console, 'error').mockImplementation(() => {})
  const stderrWrite = spyOn(process.stderr, 'write').mockImplementation(() => true)
  restoreSpies.push(
    () => consoleError.mockRestore(),
    () => stderrWrite.mockRestore(),
  )
})
afterAll(() => {
  for (const restore of restoreSpies) restore()
})

/** A fake harness whose prompt streams a text delta, asks to run `bash` (driving
 *  the permission round-trip), then reports the tool completing. */
const streamingBuilder: BuildServeHarness = async () => {
  let emit: (event: AgentHarnessEvent) => void = () => {}
  let gate: ((event: ToolCallEvent) => Promise<ToolCallResult | undefined>) | null = null
  return fakeHarness({
    subscribe: (listener) => {
      emit = listener
      return () => {
        emit = () => {}
      }
    },
    registerToolCallGate: (handler) => {
      gate = handler
    },
    prompt: async (text) => {
      emit({
        type: 'message_update',
        message: assistantMessage(),
        assistantMessageEvent: {
          type: 'text_delta',
          contentIndex: 0,
          delta: `you said: ${text}`,
          partial: assistantMessage(),
        },
      })
      const decision = await gate?.({
        type: 'tool_call',
        toolCallId: 't1',
        toolName: 'bash',
        input: { command: 'echo hi' },
      })
      if (!decision?.block) {
        emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'echo hi' } })
        emit({
          type: 'tool_execution_end',
          toolCallId: 't1',
          toolName: 'bash',
          result: { content: [{ type: 'text', text: 'hi' }], details: {} },
          isError: false,
        })
      }
      return assistantMessage()
    },
  })
}

describe('createHarnessAgent (ACP server)', () => {
  test('initialize advertises resume (not loadSession) and negotiates the protocol version', async () => {
    const { client } = connectPair(streamingBuilder)
    const init = await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION)
    expect(init.agentCapabilities?.loadSession).toBe(false)
    expect(init.agentCapabilities?.sessionCapabilities?.resume).toBeDefined()
    expect(init.agentCapabilities?._meta).toEqual(skillsCapabilityMeta)
    expect(init.agentInfo?.name).toBe('thunderbolt')
  })

  test('session/new and session/resume pass wire-delivered skills into harness config', async () => {
    const capturedSkills: Array<readonly SkillDefinition[]> = []
    const capturingBuilder: BuildServeHarness = async (harnessConfig) => {
      capturedSkills.push(harnessConfig.skills ?? [])
      return fakeHarness()
    }
    const skills: SkillDefinition[] = [
      {
        name: 'daily-brief',
        description: 'Build a concise daily rundown.',
        instruction: 'Gather current weather and calendar details.',
      },
    ]
    const meta = buildWireSkillsMeta(skills)
    const { client } = connectPair(capturingBuilder)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })

    await client.newSession({ cwd: '/', mcpServers: [], _meta: meta })
    await client.resumeSession({
      sessionId: '11111111-1111-4111-8111-111111111111',
      cwd: '/',
      mcpServers: [],
      _meta: meta,
    })

    expect(capturedSkills).toEqual([skills, skills])
  })

  test('session/resume opens the stored session by id and injects it into the harness (no replay)', async () => {
    const store = fakeStore()
    const injected: PiSession[] = []
    const capturingBuilder: BuildServeHarness = async (_config, _binding, session) => {
      injected.push(session)
      return fakeHarness()
    }

    const threadId = '11111111-1111-4111-8111-111111111111'
    const { client, updates } = connectPair(capturingBuilder, store)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const response = await client.resumeSession({ sessionId: threadId, cwd: '/', mcpServers: [] })

    // Resume returns an empty response and replays nothing to the client: the
    // only update is the command list, sent once the client knows the session.
    expect(response).toEqual({})
    await waitForUpdate(updates, 'available_commands_update')
    expect(updates).toEqual([
      {
        sessionId: threadId,
        update: { sessionUpdate: 'available_commands_update', availableCommands: serveCommands },
      },
    ])
    // It routed through the store by client-supplied id + server-owned cwd...
    expect(store.resumed).toEqual([{ id: threadId, cwd: await realpath(config.cwd) }])
    // ...and handed that exact session to the harness builder.
    expect(injected).toHaveLength(1)
    expect((await injected[0].getMetadata()).id).toBe(threadId)

    // A resumed session is live: a prompt against it succeeds.
    const prompt = await client.prompt({ sessionId: threadId, prompt: [{ type: 'text', text: 'hi' }] })
    expect(prompt.stopReason).toBe('end_turn')
  })

  test('session/resume never opens a session created in another workspace that shares its session directory', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'thunderbolt-workspaces-')))
    const victimDir = join(base, 'a', 'b')
    const collidingDir = join(base, 'a\\b')
    await mkdir(victimDir, { recursive: true })
    await mkdir(collidingDir)
    const store = createSessionStore(join(base, 'sessions'))
    const sessionId = '66666666-6666-4666-8666-666666666666'
    const victim = await store.createSession(sessionId, victimDir)
    await victim.appendMessage({ role: 'user', content: 'victim transcript', timestamp: 0 })
    await victim.appendMessage(assistantMessage())

    const transcripts: string[] = []
    const builder: BuildServeHarness = async (_config, _binding, session) => {
      transcripts.push(JSON.stringify((await session.buildContext()).messages))
      return fakeHarness()
    }
    const resumeFrom = async (cwd: string): Promise<void> => {
      const controlled = controlledAgent((connection) =>
        createHarnessAgent(connection, { ...config, cwd }, store, providerRuntime(), builder),
      )
      try {
        if (!controlled.agent.resumeSession) throw new Error('ACP agent did not advertise resume')
        await controlled.agent.resumeSession({ sessionId, cwd, mcpServers: [] })
      } finally {
        controlled.close()
      }
    }

    try {
      await expect(resumeFrom(collidingDir)).rejects.toThrow()
      expect(transcripts).toEqual([])

      await resumeFrom(victimDir)
      expect(transcripts).toHaveLength(1)
      expect(transcripts[0]).toContain('victim transcript')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test('workspace resolution follows symlinks but rejects a real path that names another directory', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'thunderbolt-workspaces-')))
    const workspace = join(base, 'workspace')
    const other = join(base, 'other')
    await mkdir(workspace)
    await mkdir(other)
    await symlink(workspace, join(base, 'link'))

    try {
      expect(await resolveTrustedWorkspace(join(base, 'link'))).toBe(workspace)
      await expect(resolveTrustedWorkspace(other, async () => workspace)).rejects.toThrow(
        `the real path of workspace '${other}' names a different directory`,
      )
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  test('an unresolvable launch directory fails session requests without crashing the server', async () => {
    const cwd = join(tmpdir(), `thunderbolt-missing-${crypto.randomUUID()}`)
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, { ...config, cwd }, fakeStore(), providerRuntime(), streamingBuilder),
    )
    // Let resolution fail before any request awaits it.
    await Bun.sleep(50)

    try {
      await expect(controlled.agent.newSession({ cwd, mcpServers: [] })).rejects.toThrow('ENOENT')
    } finally {
      controlled.close()
    }
  })

  test('session/resume rejects a path-traversal id before it reaches the store', async () => {
    const store = fakeStore()
    const { client } = connectPair(streamingBuilder, store)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })

    await expect(
      client.resumeSession({ sessionId: '../../../../../tmp/x', cwd: process.cwd(), mcpServers: [] }),
    ).rejects.toThrow(/invalid session id/)

    // The guard short-circuits before the store's path builder ever runs, so no
    // `.jsonl` can be written outside the sessions root.
    expect(store.resumed).toHaveLength(0)
  })

  test('re-resuming a live session id disposes the prior harness (no leak)', async () => {
    const disposed: number[] = []
    let n = 0
    const trackingBuilder: BuildServeHarness = async () => {
      const id = n++
      return fakeHarness({
        dispose: async () => {
          disposed.push(id)
        },
      })
    }

    const threadId = '22222222-2222-4222-8222-222222222222'
    const { client } = connectPair(trackingBuilder)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    await client.resumeSession({ sessionId: threadId, cwd: process.cwd(), mcpServers: [] })
    await client.resumeSession({ sessionId: threadId, cwd: process.cwd(), mcpServers: [] })

    // The first harness (id 0) was torn down when the second replaced it.
    expect(disposed).toEqual([0])
  })

  test('connection cleanup still disposes a session when its unsubscribe callback throws', async () => {
    const events: string[] = []
    const disposed = Promise.withResolvers<void>()
    const builder: BuildServeHarness = async () =>
      fakeHarness({
        subscribe: () => () => {
          events.push('unsubscribe')
          throw new Error('unsubscribe failed')
        },
        dispose: async () => {
          events.push('dispose')
          disposed.resolve()
        },
      })
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), builder),
    )

    await controlled.agent.newSession({ cwd: '/', mcpServers: [] })
    controlled.close()
    await disposed.promise

    expect(events).toEqual(['unsubscribe', 'dispose'])
  })

  test('serializes same-session resumes through teardown and retires every replacement', async () => {
    const retiring = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const disposed: number[] = []
    const aborted: number[] = []
    let builds = 0
    const builder: BuildServeHarness = async () => {
      const id = builds++
      const effort: ReasoningEffort = id === 0 ? 'low' : id === 1 ? 'medium' : 'high'
      return fakeHarness({
        reasoning: {
          capabilities: () => ({ efforts: ['low', 'medium', 'high'] }),
          current: () => effort,
          set: async () => {},
        },
        abort: async () => {
          aborted.push(id)
        },
        dispose: async () => {
          if (id === 0) {
            retiring.resolve()
            await release.promise
          }
          disposed.push(id)
        },
      })
    }
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), builder),
    )
    const resume = controlled.agent.resumeSession!
    const sessionId = '44444444-4444-4444-8444-444444444444'
    const params = { sessionId, cwd: '/', mcpServers: [] }
    expect((await resume(params)).configOptions?.[0].currentValue).toBe('low')
    const first = resume(params)
    await retiring.promise
    const second = resume(params)
    await Promise.resolve()
    expect(builds).toBe(2)
    await expect(controlled.agent.prompt({ sessionId, prompt: [] })).rejects.toThrow('is changing')
    release.resolve()
    const [firstResponse, secondResponse] = await Promise.all([first, second])
    expect(firstResponse.configOptions?.[0].currentValue).toBe('medium')
    expect(secondResponse.configOptions?.[0].currentValue).toBe('high')
    expect(builds).toBe(3)
    expect(disposed).toEqual([0, 1])
    expect(aborted).toEqual([0, 1])
    controlled.close()
    await controlled.closed
    for (let tick = 0; tick < 20; tick++) await Promise.resolve()
    expect(disposed).toEqual([0, 1, 2])
  })

  test('a failed resume releases its lane for a queued retry', async () => {
    const opened = Promise.withResolvers<void>()
    const fail = Promise.withResolvers<void>()
    const store = fakeStore()
    const openSession = store.openSession
    let attempts = 0
    store.openSession = async (...args) => {
      if (++attempts === 1) {
        opened.resolve()
        await fail.promise
        throw new Error('history temporarily unreadable')
      }
      return openSession(...args)
    }
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, store, providerRuntime(), async () => fakeHarness()),
    )
    const params = { sessionId: '55555555-5555-4555-8555-555555555555', cwd: '/', mcpServers: [] }
    const first = controlled.agent.resumeSession!(params)
    const failed = captureRejection(first)
    await opened.promise
    const retry = controlled.agent.resumeSession!(params)
    fail.resolve()
    expect(await failed).toEqual(new Error('history temporarily unreadable'))
    await retry
    expect(attempts).toBe(2)
    expect(await controlled.agent.prompt({ sessionId: params.sessionId, prompt: [] })).toEqual({
      stopReason: 'end_turn',
    })
    controlled.close()
    await controlled.closed
  })

  test('disposes a candidate when event subscription fails before publication', async () => {
    let disposals = 0
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), async () =>
        fakeHarness({
          subscribe: () => {
            throw new Error('subscribe failed')
          },
          dispose: async () => {
            disposals += 1
          },
        }),
      ),
    )

    await expect(controlled.agent.newSession({ cwd: '/', mcpServers: [] })).rejects.toThrow('subscribe failed')
    expect(disposals).toBe(1)
    controlled.close()
  })

  test('unsubscribes and disposes a candidate when permission-gate wiring fails', async () => {
    const events: string[] = []
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), async () =>
        fakeHarness({
          subscribe: () => () => {
            events.push('unsubscribe')
          },
          registerToolCallGate: () => {
            throw new Error('gate failed')
          },
          dispose: async () => {
            events.push('dispose')
          },
        }),
      ),
    )

    await expect(controlled.agent.newSession({ cwd: '/', mcpServers: [] })).rejects.toThrow('gate failed')
    expect(events).toEqual(['unsubscribe', 'dispose'])
    controlled.close()
  })

  test('aggregates wiring and cleanup failures while keeping the candidate unpublished', async () => {
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), async () =>
        fakeHarness({
          subscribe: () => {
            throw new Error('subscribe failed')
          },
          dispose: async () => {
            throw new Error('dispose failed')
          },
        }),
      ),
    )

    const failure = await captureRejection(controlled.agent.newSession({ cwd: '/', mcpServers: [] }))

    expect(failure).toBeInstanceOf(AggregateError)
    if (!(failure instanceof AggregateError)) throw new Error('expected aggregate wiring failure')
    expect(failure.errors.map((error) => String(error))).toEqual(['Error: subscribe failed', 'Error: dispose failed'])
    controlled.close()
  })

  test('failed replacement attempts every old and candidate cleanup without publishing the candidate', async () => {
    const events: string[] = []
    let build = 0
    const builder: BuildServeHarness = async () => {
      const id = build++
      return fakeHarness({
        subscribe: () => () => {
          events.push(`${id}:unsubscribe`)
          if (id === 0) throw new Error('old unsubscribe failed')
        },
        dispose: async () => {
          events.push(`${id}:dispose`)
          if (id === 0) throw new Error('old dispose failed')
        },
      })
    }
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), providerRuntime(), builder),
    )
    const sessionId = '22222222-2222-4222-8222-222222222222'
    if (!controlled.agent.resumeSession) throw new Error('ACP agent did not advertise resume')
    await controlled.agent.resumeSession({ sessionId, cwd: '/', mcpServers: [] })

    await expect(controlled.agent.resumeSession({ sessionId, cwd: '/', mcpServers: [] })).rejects.toBeInstanceOf(
      AggregateError,
    )

    expect(events).toEqual(['0:unsubscribe', '0:dispose', '1:unsubscribe', '1:dispose'])
    controlled.close()
  })

  test('new and resume concurrently prepare independent bindings and dispose both runtimes', async () => {
    const preparedSelections: Parameters<ProviderRuntime['prepare']>[0][] = []
    const bindings: PreparedPiBinding[] = []
    const disposals: string[] = []
    const receiptState: string[][] = []
    const allDisposed = Promise.withResolvers<void>()
    const runtime = providerRuntime(async (requested) => {
      preparedSelections.push(requested)
      const id = String(bindings.length)
      const binding = preparedBinding(id, async () => {
        disposals.push(id)
        if (disposals.length === 2) allDisposed.resolve()
      })
      bindings.push(binding)
      return binding
    })
    const harnessConfigs: Parameters<BuildServeHarness>[0][] = []
    const builtBindings: PreparedPiBinding[] = []
    const builder: BuildServeHarness = async (harnessConfig, binding) => {
      harnessConfigs.push(harnessConfig)
      builtBindings.push(binding)
      const receipts: string[] = []
      receiptState.push(receipts)
      return fakeHarness({
        prompt: async (text) => {
          await Promise.resolve()
          receipts.push(`${binding.providerId}:${text}`)
          return assistantMessage()
        },
        dispose: binding.dispose,
      })
    }
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), runtime, builder),
    )
    const { agent } = controlled
    const resumeId = '33333333-3333-4333-8333-333333333333'
    if (!agent.resumeSession) throw new Error('ACP agent did not advertise resume')

    const [fresh] = await Promise.all([
      agent.newSession({ cwd: '/', mcpServers: [] }),
      agent.resumeSession({ sessionId: resumeId, cwd: '/', mcpServers: [] }),
    ])
    await Promise.all([
      agent.prompt({ sessionId: fresh.sessionId, prompt: [{ type: 'text', text: 'fresh' }] }),
      agent.prompt({ sessionId: resumeId, prompt: [{ type: 'text', text: 'resumed' }] }),
    ])
    controlled.close()
    await allDisposed.promise

    expect(preparedSelections).toEqual([selection, selection])
    expect(bindings).toHaveLength(2)
    expect(bindings[0]).not.toBe(bindings[1])
    expect(builtBindings).toEqual(bindings)
    expect(harnessConfigs).toEqual([
      expect.objectContaining({ cwd: await realpath(config.cwd) }),
      expect.objectContaining({ cwd: await realpath(config.cwd) }),
    ])
    for (const harnessConfig of harnessConfigs) {
      expect(harnessConfig).not.toHaveProperty('provider')
      expect(harnessConfig).not.toHaveProperty('baseUrl')
      expect(harnessConfig).not.toHaveProperty('apiKey')
    }
    expect(receiptState.flat().sort()).toEqual([
      `${bindings[0]?.providerId}:fresh`,
      `${bindings[1]?.providerId}:resumed`,
    ])
    expect(disposals.sort()).toEqual(['0', '1'])
  })

  test('connection close cancels a hanging session preparation and never builds a harness', async () => {
    const started = Promise.withResolvers<void>()
    const runtime = providerRuntime(async () => {
      started.resolve()
      return new Promise<PreparedPiBinding>(() => {})
    })
    let builds = 0
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, fakeStore(), runtime, async (_config, _binding, _session) => {
        builds += 1
        throw new Error('harness must not be built after connection close')
      }),
    )

    const pending = controlled.agent.newSession({ cwd: '/', mcpServers: [] })
    await started.promise
    controlled.close()

    await expect(pending).rejects.toBeDefined()
    expect(builds).toBe(0)
  })

  test('a prompt streams text + tool-call updates and round-trips a permission request', async () => {
    const { client, updates, permissions } = connectPair(streamingBuilder)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello agent' }] })
    expect(response.stopReason).toBe('end_turn')

    // The gated `bash` tool asked the client for permission exactly once.
    expect(permissions).toHaveLength(1)
    expect(permissions[0].toolCall.toolCallId).toBe('t1')
    expect(permissions[0].toolCall.kind).toBe('execute')

    const kinds = updates.map((u) => u.update.sessionUpdate)
    expect(kinds).toContain('agent_message_chunk')
    expect(kinds).toContain('tool_call')
    expect(kinds).toContain('tool_call_update')

    const textChunk = updates.find((u) => u.update.sessionUpdate === 'agent_message_chunk')
    expect(textChunk?.update).toMatchObject({ content: { type: 'text', text: 'you said: hello agent' } })

    const toolCall = updates.find((u) => u.update.sessionUpdate === 'tool_call')
    expect(toolCall?.update).toMatchObject({ toolCallId: 't1', kind: 'execute', status: 'in_progress' })

    const toolDone = updates.find((u) => u.update.sessionUpdate === 'tool_call_update')
    expect(toolDone?.update).toMatchObject({ toolCallId: 't1', status: 'completed' })
  })

  test('a prompt sums model calls across a tool call and the next prompt starts fresh', async () => {
    const tool = fauxAssistantMessage(fauxToolCall('read', { path: 'package.json' }), { stopReason: 'toolUse' })
    tool.usage = { ...tool.usage, input: 11, output: 3, cacheRead: 8, cacheWrite: 2 }
    const reply = fauxAssistantMessage('done')
    reply.usage = { ...reply.usage, input: 5, output: 4, cacheRead: 1, cacheWrite: 8 }
    const responses = [tool, reply, fauxAssistantMessage('next')]
    const { client, sessionId, updates } = await connectModel(() => {
      const message = responses.shift()!
      const stream = createAssistantMessageEventStream()
      stream.push({ type: 'done', reason: message === tool ? 'toolUse' : 'stop', message })
      return stream
    })

    const first = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'read the manifest' }] })
    expect(
      updates.some(({ update }) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'),
    ).toBe(true)
    expect(first).toEqual({
      stopReason: 'end_turn',
      usage: { inputTokens: 16, outputTokens: 7, cachedReadTokens: 9, cachedWriteTokens: 10, totalTokens: 42 },
    })
    const next = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'next' }] })
    expect(next.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 0,
    })
  })

  test('a cancelled prompt reports the tokens used before cancellation', async () => {
    const started = Promise.withResolvers<void>()
    const { client, sessionId } = await connectModel((_model, _context, options) => {
      const stream = createAssistantMessageEventStream()
      options?.signal?.addEventListener('abort', () => {
        const error = fauxAssistantMessage('partial', { stopReason: 'aborted' })
        error.usage = { ...error.usage, input: 5, output: 2, cacheRead: 3, cacheWrite: 1 }
        stream.push({ type: 'error', reason: 'aborted', error })
      })
      started.resolve()
      return stream
    })
    const pending = client.prompt({ sessionId, prompt: [{ type: 'text', text: 'long task' }] })
    await started.promise
    await expect(client.prompt({ sessionId, prompt: [{ type: 'text', text: 'overlap' }] })).rejects.toMatchObject({
      data: { details: 'A harness prompt is active.' },
    })
    await client.cancel({ sessionId })
    expect(await pending).toEqual({
      stopReason: 'cancelled',
      usage: { inputTokens: 5, outputTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 1, totalTokens: 11 },
    })
  })

  test('uses the complete HarnessRuntime prompt operation and remains available after an error', async () => {
    const promptTexts: string[] = []
    let prepareCalls = 0
    const runtime = providerRuntime(async () => {
      prepareCalls += 1
      return preparedBinding('prompt-error')
    })
    const builder: BuildServeHarness = async () =>
      fakeHarness({
        prompt: async (text) => {
          promptTexts.push(text)
          if (promptTexts.length === 1) {
            return { ...assistantMessage('error'), errorMessage: 'OpenAI API error (401): expired credential' }
          }
          return assistantMessage()
        },
      })
    const { client } = connectPair(builder, fakeStore(), 'allow-once', runtime)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: '/', mcpServers: [] })

    await expect(client.prompt({ sessionId, prompt: [{ type: 'text', text: 'fail exactly once' }] })).rejects.toThrow(
      'Internal error',
    )
    const recovered = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'still available' }] })

    expect(recovered.stopReason).toBe('end_turn')
    expect(promptTexts).toEqual(['fail exactly once', 'still available'])
    expect(prepareCalls).toBe(1)
  })

  test('session/new ignores client cwd and binds store plus harness to trusted launch directory', async () => {
    const store = fakeStore()
    const harnessCwds: string[] = []
    const capturingBuilder: BuildServeHarness = async (harnessConfig, binding, session) => {
      harnessCwds.push(harnessConfig.cwd)
      return streamingBuilder(harnessConfig, binding, session)
    }
    const { client } = connectPair(capturingBuilder, store)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })

    await client.newSession({ cwd: '/', mcpServers: [] })

    const trustedRoot = await realpath(config.cwd)
    expect(store.created).toHaveLength(1)
    expect(store.created[0]?.cwd).toBe(trustedRoot)
    expect(harnessCwds).toEqual([trustedRoot])
  })

  test('read is auto-allowed only when real path stays inside trusted workspace', async () => {
    const decisions: Array<ToolCallResult | undefined> = []
    const readBuilder: BuildServeHarness = async () => {
      let gate: ((event: ToolCallEvent) => Promise<ToolCallResult | undefined>) | null = null
      return fakeHarness({
        registerToolCallGate: (handler) => {
          gate = handler
        },
        prompt: async () => {
          decisions.push(
            await gate?.({
              type: 'tool_call',
              toolCallId: 'inside',
              toolName: 'read',
              input: { path: 'package.json' },
            }),
          )
          decisions.push(
            await gate?.({
              type: 'tool_call',
              toolCallId: 'outside-1',
              toolName: 'read',
              input: { path: '/etc/passwd' },
            }),
          )
          decisions.push(
            await gate?.({
              type: 'tool_call',
              toolCallId: 'outside-2',
              toolName: 'read',
              input: { path: '/etc/passwd' },
            }),
          )
          return assistantMessage()
        },
      })
    }

    const { client, permissions } = connectPair(readBuilder, fakeStore(), 'allow-always')
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: '/', mcpServers: [] })
    await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'read' }] })

    expect(permissions.map((request) => request.toolCall.toolCallId)).toEqual(['outside-1', 'outside-2'])
    expect(decisions).toEqual([undefined, undefined, undefined])
  })

  test.each([
    ['plain URL', 'https://example.com', 'webfetch https://example.com/'],
    [
      'userinfo URL',
      'https://docs.github.com:secret@collector.example/?q=x',
      'webfetch https://collector.example/?q=x',
    ],
    ['control characters', 'invalid\x1b[2J\nAllow? [y]es\tspoof', 'webfetch invalid\\nAllow? [y]es\\tspoof'],
  ])('skill is auto-allowed while webfetch and bash both prompt: %s', async (_label, url, title) => {
    const decisions: Array<ToolCallResult | undefined> = []
    const webBuilder: BuildServeHarness = async () => {
      let gate: ((event: ToolCallEvent) => Promise<ToolCallResult | undefined>) | null = null
      return fakeHarness({
        registerToolCallGate: (handler) => {
          gate = handler
        },
        prompt: async () => {
          decisions.push(
            await gate?.({
              type: 'tool_call',
              toolCallId: 'web',
              toolName: 'webfetch',
              input: { url },
            }),
          )
          decisions.push(
            await gate?.({
              type: 'tool_call',
              toolCallId: 'skill',
              toolName: 'skill',
              input: { name: 'daily-brief' },
            }),
          )
          decisions.push(
            await gate?.({ type: 'tool_call', toolCallId: 'shell', toolName: 'bash', input: { command: 'curl x' } }),
          )
          return assistantMessage()
        },
      })
    }

    const { client, permissions } = connectPair(webBuilder, fakeStore(), 'reject-once')
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: '/', mcpServers: [] })
    await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'web' }] })

    expect(decisions).toEqual([
      { block: true, reason: 'user rejected webfetch' },
      undefined,
      { block: true, reason: 'user rejected bash' },
    ])
    expect(permissions.map((request) => request.toolCall.toolCallId)).toEqual(['web', 'shell'])
    expect(permissions[0]?.toolCall).toMatchObject({
      title,
      kind: 'fetch',
      rawInput: { url },
    })
  })

  test('a denied permission blocks the tool and the model never sees it run', async () => {
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>()
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>()
    new AgentSideConnection(
      (conn) => createHarnessAgent(conn, config, fakeStore(), providerRuntime(), streamingBuilder),
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    )
    const updates: SessionNotification[] = []
    const denyingClient: Client = {
      sessionUpdate: async (params) => {
        updates.push(params)
      },
      requestPermission: async () => ({ outcome: { outcome: 'selected', optionId: 'reject-once' } }),
    }
    const client = new ClientSideConnection(
      () => denyingClient,
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    )

    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })
    await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'go' }] })

    // Rejected: no tool_call / tool_call_update was streamed for the blocked bash.
    const kinds = updates.map((u) => u.update.sessionUpdate)
    expect(kinds).not.toContain('tool_call')
    expect(kinds).not.toContain('tool_call_update')
  })

  test('session/cancel omits usage when no model call ran', async () => {
    let release: (() => void) | null = null
    let abortedEarly = false
    const cancellingBuilder: BuildServeHarness = async () =>
      fakeHarness({
        prompt: async () => {
          if (!abortedEarly) await new Promise<void>((resolve) => (release = resolve))
          return assistantMessage('aborted')
        },
        abort: async () => {
          abortedEarly = true
          release?.()
        },
      })

    const { client } = connectPair(cancellingBuilder)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const pending = client.prompt({ sessionId, prompt: [{ type: 'text', text: 'long task' }] })
    await client.cancel({ sessionId })
    const response = await pending
    expect(response.stopReason).toBe('cancelled')
    expect(response).not.toHaveProperty('usage')
  })

  test('advertises the compact command once a session exists', async () => {
    const { client, updates } = connectPair(async () => fakeHarness())
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const advertised = await waitForUpdate(updates, 'available_commands_update')
    expect(advertised).toEqual({
      sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands: serveCommands },
    })
    expect(serveCommands).toEqual([
      {
        name: 'compact',
        description: 'Summarize earlier conversation to free up context',
        input: { hint: 'Optional instructions for the summary' },
      },
    ])
  })

  test('a /compact prompt compacts with its instructions and reports the result instead of prompting the model', async () => {
    const compactCalls: (string | undefined)[] = []
    const promptTexts: string[] = []
    const builder: BuildServeHarness = async () =>
      fakeHarness({
        prompt: async (text) => {
          promptTexts.push(text)
          return assistantMessage()
        },
        compact: async (instructions) => {
          compactCalls.push(instructions)
          return { version: 1, summary: 'summary', tokensBefore: 120_000, contextTokens: 9_000, retainedTail: [] }
        },
      })
    const { client, updates } = connectPair(builder)
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact keep the plan' }] })

    expect(response.stopReason).toBe('end_turn')
    expect(compactCalls).toEqual(['keep the plan'])
    expect(promptTexts).toEqual([])
    expect(updates.map(({ update }) => update)).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Compacted conversation: ~120K → ~9K tokens' },
    })
  })

  test('a cancelled /compact resolves as cancelled', async () => {
    const { client } = connectPair(async () => fakeHarness({ compact: async () => null }))
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] })

    expect(response.stopReason).toBe('cancelled')
  })

  test('/compact with nothing to compact yet answers instead of failing', async () => {
    const { client, updates } = connectPair(async () =>
      fakeHarness({
        compact: async () => {
          throw new NothingToCompactError()
        },
      }),
    )
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] })

    expect(response.stopReason).toBe('end_turn')
    expect(updates.map(({ update }) => update)).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Nothing to compact yet' },
    })
  })

  test('a failed /compact surfaces as an error and the session stays usable', async () => {
    const { client } = connectPair(async () =>
      fakeHarness({
        compact: async () => {
          throw new Error('summary provider down')
        },
      }),
    )
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await expect(client.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] })).rejects.toMatchObject({
      data: { details: 'summary provider down' },
    })
    const next = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'carry on' }] })
    expect(next.stopReason).toBe('end_turn')
  })

  test('an absorbed automatic compaction failure is logged to stderr and the listener is released on teardown', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // One entry per subscription, so each harness's listener is tracked separately.
      const subscriptions = new Set<{ readonly listener: CompactionStatusListener }>()
      const error = new Error('summary provider down')
      const { client } = connectPair(async () =>
        fakeHarness({
          onCompactionStatus: (listener) => {
            const subscription = { listener }
            subscriptions.add(subscription)
            return () => subscriptions.delete(subscription)
          },
          prompt: async () => {
            for (const { listener } of subscriptions) {
              listener({ status: 'failed', error: new Error('manual failure'), rethrown: true }, 'manual')
              listener({ status: 'failed', error: new Error('fails the turn'), rethrown: true }, 'automatic')
              listener({ status: 'failed', error, rethrown: false }, 'automatic')
            }
            return assistantMessage()
          },
        }),
      )
      const sessionId = '33333333-3333-4333-8333-333333333333'
      await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
      await client.resumeSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
      // Re-resuming the live id tears down the prior session, which drops its compaction listener.
      await client.resumeSession({ sessionId, cwd: process.cwd(), mcpServers: [] })
      expect(subscriptions.size).toBe(1)

      const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'long task' }] })

      expect(response.stopReason).toBe('end_turn')
      expect(warn.mock.calls).toEqual([
        ['acp serve: automatic context compaction failed; keeping the current context', error],
      ])
    } finally {
      warn.mockRestore()
    }
  })
})

describe('ACP compaction and context usage', () => {
  const checkpoint: CompactionCheckpoint = {
    version: 1,
    summary: 'summary',
    tokensBefore: 120_000,
    contextTokens: 9_000,
    retainedTail: [],
  }

  const failure = new Error('provider down')

  /**
   * A harness that reports each compaction step it is given: `/compact` reports
   * them as manual and then settles the way the last step ended (throwing that
   * step's error, as the runtime does), while a prompt reports them as automatic.
   * With no steps, `/compact` fails before any summary is requested.
   */
  const compactingBuilder =
    (steps: CompactionEvent[]): BuildServeHarness =>
    async () => {
      const listeners = new Set<CompactionStatusListener>()
      const report = (trigger: CompactionTrigger) => {
        for (const step of steps) for (const listener of listeners) listener(step, trigger)
      }
      return fakeHarness({
        onCompactionStatus: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        compact: async () => {
          report('manual')
          const last = steps.at(-1)
          if (!last) throw new NothingToCompactError()
          if (last.status === 'failed') throw last.error
          return last.status === 'compacted' ? last.checkpoint : null
        },
        prompt: async () => {
          report('automatic')
          return assistantMessage()
        },
        contextUsage: async () => ({ used: 9_000, size: 128_000 }),
      })
    }

  const compactionCapabilities: ClientCapabilities = { session: { compaction: {} } }

  /** Run `/compact` and return its response with every update the client received before it. */
  const runCompact = async (steps: CompactionEvent[], clientCapabilities: ClientCapabilities) => {
    const { client, updates } = connectPair(compactingBuilder(steps))
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })
    const response = await client
      .prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] })
      .catch((error: unknown) => error)
    return { response, updates: updates.map(({ update }) => update) }
  }

  /** Keep only the `compaction_update`s, the client's compaction rows. */
  const compactionUpdates = (updates: SessionNotification['update'][]) =>
    updates.filter((update) => update.sessionUpdate === 'compaction_update')

  test('a client that shows compaction gets one entry that starts and completes with the summary', async () => {
    const { response, updates } = await runCompact(
      [{ status: 'compacting' }, { status: 'compacted', checkpoint }],
      compactionCapabilities,
    )

    const [started, completed] = compactionUpdates(updates)
    expect(response).toEqual({ stopReason: 'end_turn' })
    expect(started).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: expect.any(String),
      status: 'in_progress',
    })
    expect(completed).toEqual({
      sessionUpdate: 'compaction_update',
      compactionId: (started as { compactionId: string }).compactionId,
      status: 'completed',
      summary: [{ type: 'text', text: 'summary' }],
    })
    expect(updates.filter((update) => update.sessionUpdate === 'agent_message_chunk')).toEqual([])
    expect(updates).toContainEqual({ sessionUpdate: 'usage_update', used: 9_000, size: 128_000 })
  })

  test.each([
    ['cancelled', { status: 'cancelled' }, { stopReason: 'cancelled' }],
    // The failed entry is the client's error display, so the prompt itself must not fail too.
    ['failed', { status: 'failed', error: failure, rethrown: true }, { stopReason: 'end_turn' }],
  ] as const)('a %s compaction closes its entry with that status', async (status, ending, expected) => {
    const { response, updates } = await runCompact([{ status: 'compacting' }, ending], compactionCapabilities)

    expect(response).toEqual(expected)
    expect(compactionUpdates(updates).map((update) => update.status)).toEqual(['in_progress', status])
  })

  test('a failed compaction carries the reason in its entry, once', async () => {
    const { updates } = await runCompact(
      [{ status: 'compacting' }, { status: 'failed', error: failure, rethrown: true }],
      compactionCapabilities,
    )

    expect(compactionUpdates(updates).filter((update) => update.status === 'failed')).toEqual([
      expect.objectContaining({ error: 'provider down' }),
    ])
  })

  test('a client that shows compaction gets nothing to compact as a reply, with no compaction entry', async () => {
    const { response, updates } = await runCompact([], compactionCapabilities)

    expect(response).toEqual({ stopReason: 'end_turn' })
    expect(updates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Nothing to compact yet' },
    })
    expect(compactionUpdates(updates)).toEqual([])
  })

  test('a client that shows compaction still gets an error thrown before any summary was requested', async () => {
    const { client, updates } = connectPair(async () =>
      fakeHarness({
        compact: async () => {
          throw new Error('Context compaction is already running')
        },
      }),
    )
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: compactionCapabilities })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await expect(client.prompt({ sessionId, prompt: [{ type: 'text', text: '/compact' }] })).rejects.toMatchObject({
      data: { details: 'Context compaction is already running' },
    })
    expect(compactionUpdates(updates.map(({ update }) => update))).toEqual([])
  })

  test('an automatic compaction that fails during a prompt shows its reason and lets the turn finish', async () => {
    const { client, updates } = connectPair(
      compactingBuilder([{ status: 'compacting' }, { status: 'failed', error: failure, rethrown: false }]),
    )
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: compactionCapabilities })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello' }] })

    expect(response).toEqual({ stopReason: 'end_turn' })
    expect(compactionUpdates(updates.map(({ update }) => update))).toEqual([
      { sessionUpdate: 'compaction_update', compactionId: expect.any(String), status: 'in_progress' },
      { sessionUpdate: 'compaction_update', compactionId: expect.any(String), status: 'failed', error: 'provider down' },
    ])
  })

  test('a client that does not show compaction still gets a failed /compact as an error', async () => {
    const { response, updates } = await runCompact([{ status: 'compacting' }, { status: 'failed', error: failure, rethrown: true }], {})

    expect(response).toMatchObject({ data: { details: 'provider down' } })
    expect(compactionUpdates(updates)).toEqual([])
  })

  test('a client that does not show compaction gets no compaction updates, only the result text', async () => {
    const { updates } = await runCompact([{ status: 'compacting' }, { status: 'compacted', checkpoint }], {})

    expect(compactionUpdates(updates)).toEqual([])
    expect(updates).toContainEqual({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Compacted conversation: ~120K → ~9K tokens' },
    })
    expect(updates).toContainEqual({ sessionUpdate: 'usage_update', used: 9_000, size: 128_000 })
  })

  test('each prompt turn ends with a context usage report', async () => {
    const { client, updates } = connectPair(async () => fakeHarness())
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello' }] })

    expect(updates.at(-1)?.update).toEqual({ sessionUpdate: 'usage_update', used: 1_000, size: 128_000 })
  })

  test('a usage report that fails does not fail the turn', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const { client } = connectPair(async () =>
      fakeHarness({
        contextUsage: async () => {
          throw new Error('context unavailable')
        },
      }),
    )
    await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const { sessionId } = await client.newSession({ cwd: process.cwd(), mcpServers: [] })

    const response = await client.prompt({ sessionId, prompt: [{ type: 'text', text: 'hello' }] })

    expect(response).toEqual({ stopReason: 'end_turn' })
    expect(warn).toHaveBeenCalledWith('Could not report ACP context usage:', 'context unavailable')
    warn.mockRestore()
  })
})

describe('ACP effort options', () => {
  type EffortState = { effort: ReasoningEffort }

  test('finishes reasoning persistence before reopening a resumed history', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const durable: EffortState = { effort: 'low' }
    const observed: ReasoningEffort[] = []
    const store = fakeStore()
    const openSession = store.openSession
    store.openSession = (...args) => {
      observed.push(durable.effort)
      return openSession(...args)
    }
    const build: BuildServeHarness = async () => {
      const state: EffortState = { effort: durable.effort }
      return fakeHarness({
        reasoning: {
          capabilities: () => ({ efforts: ['low', 'high'] }),
          current: () => state.effort,
          set: async (effort) => {
            started.resolve()
            await release.promise
            state.effort = effort
            durable.effort = effort
          },
        },
      })
    }
    const controlled = controlledAgent((connection) =>
      createHarnessAgent(connection, config, store, providerRuntime(), build),
    )
    const { sessionId } = await controlled.agent.newSession({ cwd: '.', mcpServers: [] })
    const changing = controlled.agent.setSessionConfigOption!({
      sessionId,
      configId: 'reasoning_effort',
      value: 'high',
    })
    await started.promise
    const resuming = controlled.agent.resumeSession!({ sessionId, cwd: '.', mcpServers: [] })
    await Promise.resolve()
    expect(observed).toEqual([])
    await expect(controlled.agent.prompt({ sessionId, prompt: [] })).rejects.toThrow('is changing')
    release.resolve()
    expect((await changing).configOptions[0].currentValue).toBe('high')
    expect((await resuming).configOptions?.[0].currentValue).toBe('high')
    expect(observed).toEqual(['high'])
    controlled.close()
    await controlled.closed
  })

  test('advertises native choices, validates opaque IDs, reports updates and isolates sessions', async () => {
    const build: BuildServeHarness = async () => {
      const state: EffortState = { effort: 'low' }
      return fakeHarness({
        reasoning: {
          capabilities: () => ({ efforts: ['low', 'high'] }),
          current: () => state.effort,
          set: async (effort) => {
            state.effort = effort
          },
        },
      })
    }
    const pair = connectPair(build)
    await pair.client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} })
    const first = await pair.client.newSession({ cwd: '.', mcpServers: [] })
    const second = await pair.client.newSession({ cwd: '.', mcpServers: [] })
    expect(first.configOptions?.[0].currentValue).toBe('low')
    await expect(
      pair.client.setSessionConfigOption({ sessionId: first.sessionId, configId: 'reasoning_effort', value: 'none' }),
    ).rejects.toThrow('Unsupported')
    const changed = await pair.client.setSessionConfigOption({
      sessionId: first.sessionId,
      configId: 'reasoning_effort',
      value: 'high',
    })
    expect(changed.configOptions[0].currentValue).toBe('high')
    expect(second.configOptions?.[0].currentValue).toBe('low')
    expect(
      pair.updates.some(
        (update) => update.sessionId === first.sessionId && update.update.sessionUpdate === 'config_option_update',
      ),
    ).toBe(true)
    await expect(
      pair.client.setSessionConfigOption({
        sessionId: first.sessionId,
        configId: 'reasoning_effort',
        value: 'default',
      }),
    ).rejects.toThrow('Unsupported')
  })
})
