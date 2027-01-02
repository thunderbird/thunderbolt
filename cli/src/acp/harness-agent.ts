/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The built-in Pi coding agent, exposed as an ACP {@link Agent}.
 *
 * This is the server half of `thunderbolt acp serve`: it implements the ACP
 * `Agent` interface on top of one {@link HarnessRuntime} per session, so the iroh/wss bridge can
 * expose OUR coding agent to a remote ACP client (the bridge otherwise only
 * proxies external stdio ACP agents). Each `session/new` builds its own harness
 * bound to server's trusted launch directory; harness run events stream back as
 * ACP `session/update` notifications via {@link createHarnessToAcpTranslator},
 * and tool-permission requests round-trip to client.
 *
 * Sessions persist to disk on the bridge machine (via {@link SessionStore}), so a
 * reconnect can rebuild the agent's execution context with `session/resume`
 * (advertised `sessionCapabilities.resume`). We use `resume` — which explicitly
 * does NOT replay history — rather than `loadSession`, because our app renders
 * the transcript from PowerSync and must not receive a replay; `loadSession`
 * stays unadvertised (`loadSession: false`). The live `Map<SessionId, Session>`
 * below remains the per-connection registry, now hydrated from disk on resume.
 */

import { isReasoningEffort } from '../../../shared/reasoning-effort.ts'
import { realpath, stat } from 'node:fs/promises'
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import type {
  Agent,
  AgentSideConnection,
  AvailableCommand,
  SessionConfigOption,
  SetSessionConfigOptionRequest,
  SetSessionConfigOptionResponse,
  AuthenticateResponse,
  CancelNotification,
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  PermissionOption,
  PromptRequest,
  PromptResponse,
  RequestPermissionOutcome,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionId,
} from '@agentclientprotocol/sdk'
import { toError } from '@earendil-works/pi-agent-core'
import type { Session as PiSession, ToolCallResult } from '@earendil-works/pi-agent-core'
import { isReadOnlyAgentTool, resolveToolPermission } from '../../../shared/agent-tool-permissions.ts'
import { readWireSkills, skillsCapabilityMeta, type SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { cliVersion } from '../cli.ts'
import { cleanupFailure, collectCleanupErrors } from '../agent/cleanup-errors.ts'
import { settleCompaction } from '../agent/compaction-text.ts'
import { createHarnessRuntime } from '../agent/harness.ts'
import type { CommandSyntaxServeConfig, HarnessConfig } from '../agent/types.ts'
import { isExistingPathInWorkspace } from '../agent/workspace-jail.ts'
import { summarizeWebUrl } from '../agent/webfetch.ts'
import { sanitizePermissionText } from '../agent/terminal-text.ts'
import type {
  CompactionStatusListener,
  HarnessRuntime,
  PreparedPiBinding,
  ProviderRuntime,
} from '../provider-runtime/types.ts'
import { parseSlashCommand, slashCommands } from '../provider-runtime/commands.ts'
import { prepareProviderBinding } from '../provider-runtime/provider-stage.ts'
import {
  createCompactionToAcpTranslator,
  createHarnessToAcpTranslator,
  toAcpStopReason,
  toToolKind,
} from './harness-to-acp.ts'
import type { SessionStore } from './session-store.ts'

/**
 * The frozen {@link HarnessRuntime} operations the ACP agent drives. Keeping the
 * surface narrow lets tests exercise the round-trip with no API key.
 */
export type ServeHarness = Pick<
  HarnessRuntime,
  | 'subscribe'
  | 'registerToolCallGate'
  | 'prompt'
  | 'compact'
  | 'onCompactionStatus'
  | 'contextUsage'
  | 'abort'
  | 'dispose'
  | 'reasoning'
>

/** Builds a {@link ServeHarness} for one disk-backed Pi session. */
export type BuildServeHarness = (
  config: HarnessConfig,
  binding: PreparedPiBinding,
  session: PiSession,
) => Promise<ServeHarness>

/** A live ACP session: its harness, the run-event subscription feeding the ACP
 *  client, and a teardown that releases the harness's execution environment. */
type Session = {
  readonly harness: ServeHarness
  unsubscribe: () => void
  activePrompt?: Pick<PromptResponse, 'usage'>
}

/** Runs both ACP session teardown actions even when the synchronous unsubscribe fails. */
const cleanupSession = async (session: Session): Promise<void> => {
  const errors = await collectCleanupErrors([session.unsubscribe, session.harness.dispose])
  if (errors.length > 0) throw cleanupFailure('ACP session cleanup failed.', errors)
}

/** Preserves a wiring failure while attaching every candidate-cleanup failure to it. */
const rejectWiring = async (session: Session, failure: Error): Promise<never> => {
  try {
    await cleanupSession(session)
  } catch (cleanupError) {
    throw cleanupFailure(failure.message, [failure, toError(cleanupError)])
  }
  throw failure
}

/**
 * Leaves a stderr trace when an automatic compaction's failure was absorbed: the
 * turn carries on near the context limit, and stdout is the JSON-RPC channel. A
 * rethrown failure, including any manual `/compact` one, already reaches the
 * client as the prompt's error.
 */
const warnOnAutomaticCompactionFailure: CompactionStatusListener = (event) => {
  if (event.status !== 'failed' || event.rethrown) return
  console.warn('acp serve: automatic context compaction failed; keeping the current context', event.error)
}

/** Canonical UUID shape that `crypto.randomUUID()` mints for every `session/new`.
 *  A `session/resume` id is always a past mint, so a legitimate one matches; the
 *  guard exists because the resumed id is client-supplied (ACP `z.string()`) and
 *  flows into the on-disk path builder, which `path.join`s it — a crafted `..`
 *  id would escape the sessions root and overwrite an arbitrary `.jsonl`. */
const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Resolve the launch directory to its real path and confirm both name the same
 * directory. Older Bun releases read a `\` in a POSIX path as a separator, so
 * `realpath('/w/a\\b')` returned `/w/a/b`, a different workspace.
 *
 * @param cwd - the directory `acp serve` was launched in
 * @param resolveRealPath - real-path resolver; injected by tests, defaults to `realpath`
 */
export const resolveTrustedWorkspace = async (
  cwd: string,
  resolveRealPath: (path: string) => Promise<string> = realpath,
): Promise<string> => {
  const resolved = await resolveRealPath(cwd)
  const [launch, canonical] = await Promise.all([stat(cwd), stat(resolved)])
  if (launch.dev !== canonical.dev || launch.ino !== canonical.ino) {
    throw new Error(`the real path of workspace '${cwd}' names a different directory`)
  }
  return resolved
}

/** The permission choices offered to the ACP client for a gated tool call.
 *  `allow-always` allows that tool for the rest of the session; the others are
 *  one-shot. Mirrors the interactive gate's allow-once/allow-session/deny. */
const permissionOptions: PermissionOption[] = [
  { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
]

/**
 * Slash commands advertised to the client. The Thunderbolt app sends a
 * `/compact` prompt only to agents that list `compact`, and the input hint lets
 * it pass instructions after the command.
 */
export const serveCommands: AvailableCommand[] = slashCommands.flatMap(({ name, description, serveInputHint }) =>
  serveInputHint === undefined ? [] : [{ name, description, input: { hint: serveInputHint } }],
)

/** Flatten an ACP prompt's content blocks into the plain text the harness takes.
 *  Only text blocks are kept — image/audio/resource blocks are not advertised in
 *  `promptCapabilities`, so a spec-respecting client never sends them. */
const promptText = (blocks: ContentBlock[]): string =>
  blocks
    .filter((block): block is ContentBlock & { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')

/**
 * Map the client's permission decision to a Pi {@link ToolCallResult}.
 * `undefined` lets the tool run; a blocking result stops it with a reason the
 * model sees. `allow-always` additionally remembers the tool for the session.
 *
 * @param outcome - the client's `session/request_permission` outcome
 * @param toolName - the tool being decided on
 * @param sessionAllowed - the per-session set of tools allowed without re-asking
 */
const toToolCallResult = (
  outcome: RequestPermissionOutcome,
  toolName: string,
  sessionAllowed: Set<string>,
): ToolCallResult | undefined => {
  const decision = resolveToolPermission(outcome, permissionOptions)
  if (decision === 'allow-always') {
    if (toolName !== 'read') sessionAllowed.add(toolName)
    return undefined
  }
  if (decision === 'allow-once') return undefined
  if (outcome.outcome === 'cancelled') return { block: true, reason: 'permission request cancelled' }
  return { block: true, reason: `user rejected ${toolName}` }
}

/**
 * Register tool-permission gate. Reads auto-run only when their real path is
 * inside workspace, including in `yolo` mode. Outside reads always prompt;
 * `skill` always runs, and other tools prompt unless `yolo` or session-allowed.
 */
const attachAcpPermissionGate = (
  harness: ServeHarness,
  conn: AgentSideConnection,
  sessionId: SessionId,
  yolo: boolean,
  workspaceRoot: string,
): void => {
  const sessionAllowed = new Set<string>()

  harness.registerToolCallGate(async ({ toolCallId, toolName, input }) => {
    if (toolName === 'skill') return undefined
    if (isReadOnlyAgentTool(toolName)) {
      const path =
        typeof input === 'object' && input !== null && 'path' in input && typeof input.path === 'string'
          ? input.path
          : undefined
      if (path && (await isExistingPathInWorkspace(workspaceRoot, path))) return undefined
    } else if (yolo || sessionAllowed.has(toolName)) {
      return undefined
    }

    const title =
      toolName === 'webfetch'
        ? `webfetch ${sanitizePermissionText(summarizeWebUrl(String(input.url ?? '')))}`
        : toolName
    const { outcome } = await conn.requestPermission({
      sessionId,
      options: permissionOptions,
      toolCall: { toolCallId, title, kind: toToolKind(toolName), rawInput: input, status: 'pending' },
    })
    return toToolCallResult(outcome, toolName, sessionAllowed)
  })
}

/**
 * Build the ACP {@link Agent} that fronts the built-in Pi harness for one
 * connection. All sessions for the connection share the invocation selection,
 * thinking/yolo options, and connection lifetime; each session gets its own harness bound to
 * server-owned workspace root. Sessions dispose when connection closes.
 *
 * @param conn - the agent-side ACP connection (used to push updates + ask permission)
 * @param config - the resolved serve configuration
 * @param store - disk-backed session store keyed by ACP `sessionId` (new + resume)
 * @param runtime - provider runtime that independently prepares each ACP session
 * @param buildServeHarness - harness builder; injected by tests, defaults to the real one
 */
export const createHarnessAgent = (
  conn: AgentSideConnection,
  config: CommandSyntaxServeConfig,
  store: SessionStore,
  runtime: ProviderRuntime,
  buildServeHarness: BuildServeHarness = createHarnessRuntime,
): Agent => {
  const sessions = new Map<SessionId, Session>()
  const pendingSessionChanges = new Map<SessionId, Promise<unknown>>()
  const trustedWorkspace = resolveTrustedWorkspace(config.cwd)
  // Each session request awaits and reports the failure; this only stops an early rejection crashing the server.
  trustedWorkspace.catch(() => {})

  // Release every session's execution environment when the connection ends, so
  // a dropped client never leaks the harness's temp dirs / shell. Deferred a
  // microtask because `AgentSideConnection` invokes this factory *before* it
  // wires up `conn.closed`, which would otherwise throw when read here. Disposes
  // independently (one failure can't strand the rest) and logs any failure.
  queueMicrotask(() => {
    void conn.closed
      .then(async () => {
        const open = [...sessions.values()]
        sessions.clear()
        const outcomes = await Promise.allSettled(open.map(cleanupSession))
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') {
            process.stderr.write(`⚡ acp serve: session dispose failed: ${String(outcome.reason)}\n`)
          }
        }
      })
      .catch((err) => {
        process.stderr.write(`⚡ acp serve: connection cleanup error: ${toError(err).message}\n`)
      })
  })

  const requireSession = (sessionId: SessionId): Session => {
    const session = sessions.get(sessionId)
    if (!session) throw RequestError.invalidParams(undefined, `unknown session '${sessionId}'`)
    return session
  }

  /** Serialize history-affecting session changes before a replacement can open its view. */
  const changeSession = async <Result>(sessionId: SessionId, operation: () => Promise<Result>): Promise<Result> => {
    const previous = pendingSessionChanges.get(sessionId)
    const pending = (async () => {
      // A failed change releases the lane; other sessions remain independent.
      await previous?.catch(() => {})
      conn.signal.throwIfAborted()
      return operation()
    })()
    pendingSessionChanges.set(sessionId, pending)
    try {
      return await pending
    } finally {
      if (pendingSessionChanges.get(sessionId) === pending) pendingSessionChanges.delete(sessionId)
    }
  }

  // ACP lets an agent send `compaction_update` only to a client that advertised it.
  let clientShowsCompaction = false
  // Failures the client already shows as a failed compaction_update, so /compact
  // does not report them a second time as a failed prompt.
  const shownCompactionFailures = new WeakSet<Error>()

  /**
   * Report how full the session's context is, so the client's meter tracks each
   * turn and compaction. Never rejects: a meter update must not decide a prompt's
   * outcome, and a closed stream is ordinary teardown.
   */
  const reportUsage = async (sessionId: SessionId, harness: ServeHarness): Promise<void> => {
    try {
      const usage = await harness.contextUsage()
      await conn.sessionUpdate({ sessionId, update: { sessionUpdate: 'usage_update', ...usage } })
    } catch (error) {
      if (!conn.signal.aborted) console.warn('Could not report ACP context usage:', toError(error).message)
    }
  }

  const initializeResponse: InitializeResponse = {
    // We implement exactly one protocol version, so we always answer with it —
    // the only version we could honestly negotiate. A client that can't speak it
    // disconnects (per ACP initialization).
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'thunderbolt', version: cliVersion },
    agentCapabilities: {
      // We do not replay history (the app renders from PowerSync), so we
      // advertise `resume` — no-replay context restore — not `loadSession`.
      loadSession: false,
      sessionCapabilities: { resume: {} },
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      _meta: skillsCapabilityMeta,
    },
    authMethods: [],
  }

  const initialize = async (params: InitializeRequest): Promise<InitializeResponse> => {
    clientShowsCompaction = Boolean(params.clientCapabilities?.session?.compaction)
    return initializeResponse
  }

  /** Per-session harness config rooted at server-owned launch directory. */
  const harnessConfigFor = (workspaceRoot: string, skills: readonly SkillDefinition[]): HarnessConfig => ({
    cwd: workspaceRoot,
    workspaceRoot,
    thinking: config.thinking,
    announceModel: true,
    skills,
  })

  /** Build the harness on `session`, wire its run events + permission gate to the
   *  ACP connection, and register it live. Shared by new and resume — the only
   *  difference between them is which {@link PiSession} is handed in. */
  const activate = async (
    sessionId: SessionId,
    workspaceRoot: string,
    session: PiSession,
    skills: readonly SkillDefinition[],
    phase: string,
  ): Promise<Session> => {
    const binding = await prepareProviderBinding(runtime, config.selection, { signal: conn.signal })
    const harness = await buildServeHarness(harnessConfigFor(workspaceRoot, skills), binding, session)

    // If the client vanished while the harness was being built, the cleanup
    // microtask already ran against a map without this session — dispose now so
    // the freshly-built harness can't leak its temp dirs / shell.
    if (conn.signal.aborted) {
      await harness.dispose()
      throw RequestError.internalError(undefined, `connection closed during ${phase}`)
    }

    const translator = createHarnessToAcpTranslator((update) => {
      // Fire-and-forget: the SDK serializes writes on one queue, so updates
      // emitted in order arrive in order. A rejection means the client went away
      // mid-turn (the stream closed) — benign teardown, not an error to surface —
      // so swallow it to avoid an unhandled rejection; the connection close is the
      // real signal that ends the run.
      void conn.sessionUpdate({ sessionId, update }).catch(() => {})
    })
    const compactionTranslator = createCompactionToAcpTranslator((update) => {
      void conn.sessionUpdate({ sessionId, update }).catch(() => {})
    })
    const candidate: Session = { harness, unsubscribe: () => {} }
    try {
      const unsubscribes = [
        harness.subscribe((event) => {
          translator.handle(event)
          const prompt = candidate.activePrompt
          if (!prompt || event.type !== 'turn_end' || event.message.role !== 'assistant') return

          // Pi ends a turn after each model call, including calls that request tools.
          const { input, output, cacheRead, cacheWrite } = event.message.usage
          const prior = prompt.usage
          prompt.usage = {
            inputTokens: (prior?.inputTokens ?? 0) + input,
            outputTokens: (prior?.outputTokens ?? 0) + output,
            cachedReadTokens: (prior?.cachedReadTokens ?? 0) + cacheRead,
            cachedWriteTokens: (prior?.cachedWriteTokens ?? 0) + cacheWrite,
            totalTokens: (prior?.totalTokens ?? 0) + input + output + cacheRead + cacheWrite,
          }
        }),
        harness.onCompactionStatus((event, trigger) => {
          warnOnAutomaticCompactionFailure(event, trigger)
          if (clientShowsCompaction) {
            compactionTranslator.handle(event)
            if (event.status === 'failed') shownCompactionFailures.add(event.error)
          }
          // A manual `/compact` reports usage itself, before its prompt ends.
          if (event.status === 'compacted' && trigger === 'automatic') void reportUsage(sessionId, harness)
        }),
      ]
      candidate.unsubscribe = () => {
        for (const unsubscribe of unsubscribes) unsubscribe()
      }
      attachAcpPermissionGate(harness, conn, sessionId, config.yolo, workspaceRoot)
    } catch (error) {
      return rejectWiring(candidate, toError(error))
    }

    // Re-activating a live id (e.g. a repeated session/resume on one connection)
    // replaces the entry — tear down the prior harness + subscription first so it
    // can't leak its execution env or double-append the shared disk log.
    const previous = sessions.get(sessionId)
    if (previous) {
      sessions.delete(sessionId)
      try {
        await cleanupSession(previous)
      } catch (error) {
        return rejectWiring(candidate, toError(error))
      }
    }
    if (conn.signal.aborted) {
      return rejectWiring(candidate, RequestError.internalError(undefined, `connection closed during ${phase}`))
    }
    sessions.set(sessionId, candidate)
    // A macrotask, so the session/new or session/resume response is written
    // first and the client knows the id this update addresses. That holds while
    // nothing between here and the SDK queueing the response waits on a timer or
    // I/O; the Thunderbolt app also keeps an update for a session it has not
    // seen yet, so a late response would only delay the command list.
    setTimeout(() => {
      void conn
        .sessionUpdate({
          sessionId,
          update: { sessionUpdate: 'available_commands_update', availableCommands: serveCommands },
        })
        .catch((error: unknown) => {
          // A closed connection is ordinary teardown; anything else would
          // silently hide /compact from the client, so say so.
          if (!conn.signal.aborted) console.warn('Could not advertise ACP commands:', toError(error).message)
        })
    }, 0)
    return candidate
  }

  /** Advertise the native levels this session can actually apply. */
  const sessionConfig = ({ reasoning }: ServeHarness): { configOptions?: SessionConfigOption[] } => {
    const capabilities = reasoning.capabilities()
    const efforts = capabilities.efforts
    const current = reasoning.current()
    if (!efforts.length || current === undefined) return {}
    return {
      configOptions: [
        {
          id: 'reasoning_effort',
          name: 'Reasoning effort',
          category: 'thought_level',
          type: 'select',
          currentValue: current,
          options: efforts.map((value) => ({
            value,
            name: value === 'none' ? 'Off' : capabilities.kind === 'toggle' ? 'On' : value,
          })),
        },
      ],
    }
  }

  const setSessionConfigOption = async (
    params: SetSessionConfigOptionRequest,
  ): Promise<SetSessionConfigOptionResponse> =>
    changeSession(params.sessionId, async () => {
      const session = requireSession(params.sessionId)
      const reasoning = session.harness.reasoning
      if (
        params.configId !== 'reasoning_effort' ||
        !isReasoningEffort(params.value) ||
        !reasoning.capabilities().efforts.includes(params.value)
      ) {
        throw RequestError.invalidParams(undefined, 'Unsupported reasoning configuration')
      }
      await reasoning.set(params.value)
      conn.signal.throwIfAborted()
      const configOptions = sessionConfig(session.harness).configOptions ?? []
      await conn.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions },
      })
      return { configOptions }
    })

  const newSession = async (params: NewSessionRequest): Promise<NewSessionResponse> => {
    const sessionId = crypto.randomUUID()
    const workspaceRoot = await trustedWorkspace
    const session = await store.createSession(sessionId, workspaceRoot)
    const active = await activate(sessionId, workspaceRoot, session, readWireSkills(params._meta), 'session/new')
    return { sessionId, ...sessionConfig(active.harness) }
  }

  // Resume a prior thread on a fresh process: rehydrate the agent's execution
  // context from the on-disk log keyed by the client-supplied sessionId. No
  // history is replayed to the client (the app already rendered it from
  // PowerSync); we only re-seed the harness. Malformed ids reject at wire
  // boundary; missing logs reject so client creates new session and reseeds
  // transcript instead of accepting an empty resume.
  const resumeSession = async (params: ResumeSessionRequest): Promise<ResumeSessionResponse> => {
    // Reject a crafted id at the wire boundary before it reaches the on-disk path
    // builder — a `..` segment would let the write escape the sessions root.
    if (!sessionIdPattern.test(params.sessionId)) {
      throw RequestError.invalidParams(undefined, `invalid session id '${params.sessionId}'`)
    }
    return changeSession(params.sessionId, async () => {
      // Stop writes to the durable history before opening its replacement view.
      await sessions.get(params.sessionId)?.harness.abort()
      conn.signal.throwIfAborted()
      const workspaceRoot = await trustedWorkspace
      const session = await store.openSession(params.sessionId, workspaceRoot)
      const active = await activate(
        params.sessionId,
        workspaceRoot,
        session,
        readWireSkills(params._meta),
        'session/resume',
      )
      return sessionConfig(active.harness)
    })
  }

  /**
   * Run `/compact`. A client that shows compaction already has the summary, or
   * the failure with its reason, from the compaction_update, so the prompt just
   * ends. A conversation with nothing to summarize yet never requested one, so
   * every client gets that as a reply: a JSON-RPC error reads as a failure to
   * retry. Other errors thrown before a summary is requested still reject.
   */
  const compactCommand = async (
    sessionId: SessionId,
    harness: ServeHarness,
    instructions: string | undefined,
  ): Promise<PromptResponse> => {
    try {
      const outcome = await settleCompaction(harness.compact(instructions))
      if (outcome.kind === 'cancelled') return { stopReason: 'cancelled' }
      if (outcome.kind === 'compacted') await reportUsage(sessionId, harness)
      if (outcome.kind === 'compacted' && clientShowsCompaction) return { stopReason: 'end_turn' }
      await conn.sessionUpdate({
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: outcome.text } },
      })
      return { stopReason: 'end_turn' }
    } catch (error) {
      if (error instanceof Error && shownCompactionFailures.has(error)) return { stopReason: 'end_turn' }
      throw error
    }
  }

  const prompt = async (params: PromptRequest): Promise<PromptResponse> => {
    if (pendingSessionChanges.has(params.sessionId)) {
      throw RequestError.invalidParams(undefined, `session '${params.sessionId}' is changing`)
    }
    const session = requireSession(params.sessionId)
    if (session.activePrompt) throw new Error('A harness prompt is active.')
    const text = promptText(params.prompt)
    const parsed = parseSlashCommand(text)
    if (parsed?.command.mode === 'compact') return compactCommand(params.sessionId, session.harness, parsed.args)
    session.activePrompt = {}
    try {
      const result = await session.harness.prompt(text)
      await reportUsage(params.sessionId, session.harness)
      // A failed turn resolves (it doesn't throw) with `stopReason: 'error'`, which
      // has no ACP equivalent — surface it loudly as a JSON-RPC error instead.
      if (result.stopReason === 'error') throw new Error(result.errorMessage ?? 'the model request failed')
      return { stopReason: toAcpStopReason(result.stopReason), ...session.activePrompt }
    } finally {
      session.activePrompt = undefined
    }
  }

  const cancel = async (params: CancelNotification): Promise<void> => {
    await sessions.get(params.sessionId)?.harness.abort()
  }

  // No authentication: the transport (loopback wss / allowlisted iroh) is the
  // trust boundary, so `authenticate` is a no-op the client should never need.
  const authenticate = async (): Promise<AuthenticateResponse> => ({})

  return { initialize, newSession, resumeSession, setSessionConfigOption, prompt, cancel, authenticate }
}
