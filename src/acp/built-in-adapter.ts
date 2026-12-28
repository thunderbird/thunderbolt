/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Built-in adapter — the app's first-party agent, exposed through the same
 * `AgentAdapter` seam as every ACP agent. Selecting it must look identical to
 * the user: the chat layer calls `adapter.fetch(init, ctx)` and streams the
 * returned `Response` body unchanged.
 *
 * Engine routing (behind the seam, invisible to the chat layer):
 *
 *   - **Anthropic, OpenAI-wire, and confidential Tinfoil models** run on the
 *     in-browser Pi {@link AgentHarness} (`shared/agent-core`): a real coding agent
 *     (bash/read/write/edit over an OPFS-backed ZenFS sandbox) whose LLM HTTP
 *     flows through the app's per-provider fetch (proxy fetch, or the thunderbolt
 *     SSO fetch). Its Pi event stream is translated to the AI SDK v5 UI message
 *     stream by `piHarnessToUiMessageStream`. The engine is `import()`-ed lazily
 *     (see `fetchViaHarness`) so its weight stays off the chat entry chunk.
 *   - Any non-Tinfoil model id the chosen Pi provider can't resolve falls back
 *     to the legacy `aiFetchStreamingResponse` pipeline.
 *
 * Each thread keeps a PERSISTENT harness (cached per `threadId` for the life of
 * the adapter), mirroring the ACP path's per-thread session model: the first turn
 * builds the harness (seeding any prior turns as history so a resumed conversation
 * has context — `buildAppHarness({ history })`), and every later turn prompts that
 * same live harness, whose session already holds the running transcript — no
 * re-seeding. The cache is tagged with a config SIGNATURE (model / provider / api
 * key / stable system prompt / thinking level / reasoning / regenerate revision):
 * switching any of these mid-thread rebuilds the harness from request-body history
 * (the workspace is kept so its files survive the rebuild). The device-local
 * execution choice also participates in that signature: Local sandbox uses a
 * jailed OPFS workspace; This computer uses desktop IPC for real files and bash.
 * Both engines gate tools through the selected approval policy. OPFS isolation
 * does not contain network-capable app, integration, or MCP tools.
 *
 * No ACP handshake either way; `capabilities` is null and `ensureSession` is a
 * no-op (no wire to warm). `disconnect` is real: it disposes every cached harness
 * and removes only standalone sandbox workspaces. Project and computer files are preserved.
 */

import { bindModelProvider, type ModelProviderBinding } from '@/providers/model-connection'
import { readProfileThinkingLevel } from '@/ai/profile-thinking-level'
import {
  aiFetchStreamingResponse,
  prepareAiRequestConfig,
  resolveManagedAnthropicConnection,
  resolveOpenAiCompatConnection,
  type PreparedAiRequestConfig,
} from '@/ai/fetch'
import { getKnownImageSupport } from '@/ai/image-support'
import type { WebToolBudget } from '@/ai/web-tool-budget'
import { recordDebugTranscriptSystemPrompts } from '@/debug-transcript/recorder'
import { webToolNames } from '@/lib/tools'
import { loadedToolNamesFromCalls, loadedToolNamesFromHistory, selectActiveToolNames } from '@/ai/load-tools-tool'
import { tinfoilSession } from '@/lib/tinfoil-session'
import { createLiveProxyFetch } from '@/lib/proxy-fetch'
import { isSsoMode } from '@/lib/auth-mode'
import { getAuthToken } from '@/lib/auth-token'
import { appVersionHeader, getAppVersion } from '@/lib/app-version'
import { handleAppVersionUnsupported } from '@/lib/app-version-unsupported'
import { handleSessionRejected } from '@/lib/session-rejected'
import type { Agent, AgentAdapter, AgentAdapterContext } from '@/types/acp'
import type { ModelProfile, ThunderboltUIMessage, UIMessageMetadata } from '@/types'
import { getMessageCache } from '@/dal/chat-messages'
import { getDb } from '@/db/database'
import { loadPerSendNotes } from '@/ai/per-send-notes'
import type { ReadMessageCache } from '@/widgets/ask/message-asks'
import { extractLastUserText, loadSkillTokenInstructions } from '@/skills/resolve-skill-system-messages'
import { getPlatform, isTauriDesktop } from '@/lib/platform'
import { invoke } from '@tauri-apps/api/core'
import { createLocalAppTools } from '@/local-apps/local-app-tools'
import { createShowFileTool, showFileToolName } from '@/pages/show-file-tool'
import { pageController } from '@/pages/page-controller'
import { browserController } from '@/browser/browser-controller'
import { defaultAgentExecution, type AgentExecution } from '@/agent-execution/store'
import { createToolAuthorizer } from '@/agent-execution/approval'
import type {
  AppHarness,
  BuildAppHarnessOptions,
  CompactionCheckpoint,
  PiModelDescriptor,
  SeedTurn,
} from '@shared/agent-core'
import { buildClientIdentityBlock } from '@shared/agent-core/client-identity'
import { appHarnessEnvironmentPrompt } from '@shared/agent-core/environment-prompt'
import { inferenceModelHeader } from '@shared/inference-usage'
import type { AgentHarness, AgentHarnessTool, ThinkingLevel } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import type { AttestedTinfoilClient } from '@/attestation/tinfoil'
import {
  evictSystemTinfoilClient,
  evictUserTinfoilClient,
  getSystemTinfoilClient,
  getTinfoilClient,
  isTinfoilAttestationFailure,
} from '@/ai/tinfoil-client'
import { prepareBuiltInConversation, prepareBuiltInHistory } from './built-in-conversation'
import { isOrgAnthropicModel, isPiModelCandidate } from './built-in-model-support'
import { managedAnthropicCatalog } from '@/ai/managed-model-id'

/** The type of the lazily-imported Pi engine module. A pure type reference — it
 *  resolves the module's shape for the compiler without emitting a runtime
 *  import, so the ~8MB engine stays in the async chunk loaded inside
 *  {@link fetchViaHarness}, never on the chat entry bundle. */
type AgentCoreModule = typeof import('@shared/agent-core')

/** A thread's live harness plus the workspace it is bound to. Kept in the
 *  per-adapter cache so the conversation (which lives in the harness session) and
 *  its isolated OPFS workspace persist across the thread's turns. */
type HarnessRecord = {
  readonly harness: AppHarness
  readonly execution?: BuildAppHarnessOptions['execution']
  /** Coding tools owned by agent-core; app/MCP tools are replaced every send. */
  readonly baseTools: AgentHarnessTool<undefined>[]
  /** Mutable prompt cell read by the harness's per-turn system-prompt callback. */
  readonly systemPrompt: { current: string }
}

/** A thread's cached build, tagged with the config {@link harnessSignature} it was
 *  built for so a mid-thread config switch is detected and rebuilt. */
type CachedHarness = {
  /** Null after compaction or a failed run: rebuild from the caller's durable transcript. */
  signature: string | null
  /** Last user turn represented by this session; other agents can extend the transcript. */
  lastUserMessageId: string | undefined
  /** The build PROMISE (see {@link HarnessCache}). */
  readonly record: Promise<HarnessRecord>
  /** The workspace outlives individual builds, including failed replacements. */
  readonly removeWorkspace: () => Promise<void>
}

/** Per-thread harness cache: one persistent harness per chat thread, reused across
 *  that thread's turns while its config signature is unchanged. Stores the build
 *  PROMISE (not the resolved record) so concurrent first-turns dedupe to a single
 *  build; a failed build is invalidated so the next turn retries against a fresh
 *  harness. */
type HarnessCache = Map<string, CachedHarness>

/** Native output belongs to one adapter lifetime, independent of harness rebuilds. */
type NativeOutputScope = {
  readonly owner: string
  closed: boolean
  cleanup?: () => Promise<void>
}

/** Stable and volatile prompt parts needed by the Pi harness. */
type AppHarnessSystemPromptConfig = Pick<
  PreparedAiRequestConfig,
  'stableSystemPrompt' | 'volatileSystemPrompt' | 'supportsTools'
>

/** Production injection point — production binds to `aiFetchStreamingResponse`. */
export type AiFetchStreamingResponseFn = typeof aiFetchStreamingResponse

export type BuiltInAdapterOptions = {
  /** Inject for tests so we don't touch the AI SDK / DB / settings stack. */
  aiFetch?: AiFetchStreamingResponseFn
  /** Lazy engine loader injection for adapter-level tests. */
  loadAgentCore?: () => Promise<AgentCoreModule>
  /** Shared per-send config preparation injection for adapter-level tests. */
  prepareConfig?: typeof prepareAiRequestConfig
  /** Attachment/history preparation injection for adapter-level tests. */
  prepareConversation?: typeof prepareBuiltInConversation
  /** Message-cache reader for the ask note; tests inject one instead of a database. */
  readMessageCache?: ReadMessageCache
  /** Attested-client seams for adapter tests. */
  getSystemTinfoilClient?: typeof getSystemTinfoilClient
  getTinfoilClient?: typeof getTinfoilClient
  evictSystemTinfoilClient?: typeof evictSystemTinfoilClient
  evictUserTinfoilClient?: typeof evictUserTinfoilClient
  getAuthToken?: typeof getAuthToken
  isSsoMode?: typeof isSsoMode
}

type TinfoilClientOptions = Pick<
  BuiltInAdapterOptions,
  | 'getSystemTinfoilClient'
  | 'getTinfoilClient'
  | 'evictSystemTinfoilClient'
  | 'evictUserTinfoilClient'
  | 'getAuthToken'
  | 'isSsoMode'
>

/** Reasoning depth used when a model carries no explicit profile config. Mirrors
 *  the adaptive default the anthropic path has always used, so deriving the level
 *  never regresses a model that didn't configure one. */
const fallbackThinkingLevel: ThinkingLevel = 'medium'

/** The Pi thinking level for a model: its explicit profile reasoning config, else
 *  the adaptive fallback. Used for the anthropic path (whose catalog model is
 *  natively adaptive) and as the effort for OpenAI-wire reasoning models. */
const deriveThinkingLevel = (profile: ModelProfile | null): ThinkingLevel =>
  readProfileThinkingLevel(profile?.providerOptions) ?? fallbackThinkingLevel

/** Whether an OpenAI-wire model should request reasoning at all. Only models
 *  whose profile configures a non-`off` effort opt in; without config (or with an
 *  explicit `off`/`disabled`) the synthetic Pi model stays non-reasoning (Pi then
 *  sends no `reasoning_effort`, matching the legacy pipeline, which only forwards
 *  configured providerOptions). */
const hasExplicitReasoning = (profile: ModelProfile | null): boolean => {
  const level = readProfileThinkingLevel(profile?.providerOptions)
  return level !== null && level !== 'off'
}

/** Parse the AI SDK request transcript for Pi-specific content preparation. */
const parseMessages = (init: RequestInit): ThunderboltUIMessage[] => {
  const body = z.string().safeParse(init.body)
  if (!body.success) {
    throw new Error('Built-in adapter expects a string body on init')
  }
  return (JSON.parse(body.data) as { messages: ThunderboltUIMessage[] }).messages
}

/** A resolved Pi model descriptor plus the thinking level derived from its
 *  profile. A null result at the call site means the model isn't Pi-serviceable
 *  (an anthropic id Pi's catalog lacks, or an OpenAI-wire provider missing its
 *  api key / url) and the request falls back to the legacy pipeline. */
export type ResolvedPiModel = {
  readonly descriptor: PiModelDescriptor
  readonly thinkingLevel: ThinkingLevel
  readonly providerBinding?: ModelProviderBinding
  /** The selected model row's id. Managed calls route on it, so a harness built for another row is stale. */
  readonly modelRowId?: string
  /** Attested transport identity used only to invalidate the local harness cache. */
  readonly tinfoilClient?: AttestedTinfoilClient
}

/** Time a Tinfoil client acquisition without changing its error behavior. */
const acquireTinfoilClient = async <Client>(
  acquire: () => Promise<Client>,
  telemetry: AgentAdapterContext['telemetry'],
): Promise<Client> => {
  telemetry?.startPhase('attestation')
  try {
    return await acquire()
  } finally {
    telemetry?.endPhase('attestation')
  }
}

/** Run one request through an attested client and evict only wedged transports. */
const fetchTinfoil = async (
  client: AttestedTinfoilClient,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  evictClient: (client: AttestedTinfoilClient) => void,
): Promise<Response> => {
  try {
    return await client.fetch(input, init)
  } catch (error) {
    if (isTinfoilAttestationFailure(error)) {
      evictClient(client)
    }
    throw error
  }
}

/** {@link resolvePiModelDescriptor} tagged with the selected model row's id. */
export const resolvePiModel = async (
  ...args: Parameters<typeof resolvePiModelDescriptor>
): Promise<ResolvedPiModel | null> => {
  const resolved = await resolvePiModelDescriptor(...args)
  return resolved && { ...resolved, modelRowId: args[1].selectedModel.id }
}

/** Resolve the selected model to a Pi descriptor + thinking level, or null to
 *  fall back to legacy. Anthropic ids must exist in Pi's built-in catalog;
 *  OpenAI-wire providers must resolve a connection (api key / url present). The
 *  thinking level is derived from the model's profile for both families. */
const resolvePiModelDescriptor = async (
  agentCore: AgentCoreModule,
  context: Pick<AgentAdapterContext, 'selectedModel' | 'getProxyFetch' | 'telemetry'>,
  profile: ModelProfile | null,
  options: TinfoilClientOptions = {},
): Promise<ResolvedPiModel | null> => {
  const { model, wrapFetch, api, binding: providerBinding } = await bindModelProvider(context.selectedModel)
  const thinkingLevel = deriveThinkingLevel(profile)
  // Pi strips image blocks from text-only descriptors. Only models known not to
  // read images are text-only: the composer checks an unknown model before an
  // image is sent (see use-image-support-check.ts), and an unresolved check sends
  // the image so the provider's own rejection surfaces instead.
  const supportsImages = getKnownImageSupport(model) !== 'unsupported'
  if (model.provider === 'tinfoil') {
    if (model.isSystem === 1) {
      const acquireSystemClient = options.getSystemTinfoilClient ?? getSystemTinfoilClient
      const client = await acquireTinfoilClient(
        () =>
          acquireSystemClient({
            trace_id: context.telemetry?.traceId,
            engine: 'pi',
            provider: model.provider,
            model_id: model.id,
          }),
        context.telemetry,
      )
      const evictClient = options.evictSystemTinfoilClient ?? evictSystemTinfoilClient
      const readAuthToken = options.getAuthToken ?? getAuthToken
      const readSsoMode = options.isSsoMode ?? isSsoMode
      const fetch: PiModelDescriptor['fetch'] = async (input, init) => {
        const token = readAuthToken()
        const headers = new Headers(init?.headers)
        headers.set(inferenceModelHeader, model.model)
        for (const [key, value] of Object.entries(appVersionHeader())) {
          headers.set(key, value)
        }
        const upstreamInit: RequestInit = { ...init, headers }
        if (readSsoMode() && !token) {
          upstreamInit.credentials = 'include'
          headers.delete('authorization')
        } else if (token) {
          headers.set('Authorization', `Bearer ${token}`)
        }
        const response = await fetchTinfoil(client, input, upstreamInit, evictClient)
        handleAppVersionUnsupported(response.status)
        await handleSessionRejected(response)
        return response
      }
      return {
        descriptor: {
          kind: 'confidential',
          providerId: 'tinfoil',
          modelId: model.model,
          vendor: model.vendor,
          baseURL: client.baseURL,
          apiKey: 'thunderbolt-managed',
          fetch,
          reasoning: true,
          contextWindow: model.contextWindow ?? undefined,
          supportsImages,
        },
        thinkingLevel,
        providerBinding,
        tinfoilClient: client,
      }
    }
    const usesLegacySession = !model.providerConnectionId && model.oauthProvider === 'tinfoil'
    const apiKey = usesLegacySession ? await tinfoilSession.getAccessToken() : model.apiKey
    if (!apiKey) {
      throw new Error('No API key provided for Tinfoil provider')
    }
    const acquireUserClient = options.getTinfoilClient ?? getTinfoilClient
    const client = await acquireTinfoilClient(
      () =>
        acquireUserClient({
          trace_id: context.telemetry?.traceId,
          engine: 'pi',
          provider: model.provider,
          model_id: model.id,
        }),
      context.telemetry,
    )
    const evictClient = options.evictUserTinfoilClient ?? evictUserTinfoilClient
    const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      // Long-running agent turns can outlive an access token. Refresh before each
      // encrypted request, not just when building the harness at turn start.
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      if (usesLegacySession) {
        headers.set('Authorization', `Bearer ${await tinfoilSession.getAccessToken()}`)
      }
      const request = { ...init, headers }
      return fetchTinfoil(client, input, request, evictClient)
    }
    return {
      descriptor: {
        kind: 'confidential',
        providerId: 'tinfoil',
        modelId: model.model,
        vendor: null,
        baseURL: client.baseURL,
        apiKey,
        fetch: wrapFetch(Object.assign(fetch, { preconnect: async () => false })),
        reasoning: hasExplicitReasoning(profile),
        contextWindow: model.contextWindow ?? undefined,
        // The user picks any Tinfoil model here, and one with a small output limit rejects a larger budget.
        maxTokens: 8_192,
        supportsImages,
      },
      thinkingLevel,
      providerBinding,
      tinfoilClient: client,
    }
  }
  if (model.provider === 'anthropic') {
    if (!agentCore.isKnownAnthropicModel(model.model)) {
      return null
    }
    return {
      descriptor: {
        kind: 'anthropic',
        modelId: model.model,
        apiKey: model.apiKey ?? '',
        contextWindow: model.contextWindow ?? undefined,
        fetch: wrapFetch(createLiveProxyFetch(context.getProxyFetch)),
      },
      thinkingLevel,
      providerBinding,
    }
  }
  // A managed Anthropic-wire model the catalog doesn't know: Pi gets its own facts.
  if (isOrgAnthropicModel(model)) {
    const connection = resolveManagedAnthropicConnection(model, context.getProxyFetch)
    return {
      descriptor: {
        kind: 'anthropic',
        modelId: model.model,
        baseURL: connection.baseURL,
        contextWindow: model.contextWindow ?? undefined,
        apiKey: connection.apiKey,
        fetch: connection.fetch,
        synthetic: { supportsImages },
      },
      thinkingLevel,
      providerBinding,
    }
  }
  if (model.provider === 'thunderbolt' && model.vendor === 'anthropic') {
    const { catalogModelId, thinkingLevelMap } = managedAnthropicCatalog(model.model)
    if (!agentCore.isKnownAnthropicModel(catalogModelId)) {
      return null
    }
    const connection = resolveManagedAnthropicConnection(model, context.getProxyFetch)
    return {
      descriptor: {
        kind: 'anthropic',
        modelId: model.model,
        catalogModelId,
        thinkingLevelMap,
        baseURL: connection.baseURL,
        contextWindow: model.contextWindow ?? undefined,
        apiKey: connection.apiKey,
        fetch: connection.fetch,
      },
      thinkingLevel,
      providerBinding,
    }
  }
  const connection = resolveOpenAiCompatConnection(model, context.getProxyFetch)
  // Pi's openai-completions client requires a bearer key (it throws on an empty
  // one with no auth header). A `custom` model pointing at a no-auth local
  // endpoint (ollama / llama.cpp) has no key, so it stays on the legacy pipeline
  // (which omits the Authorization header) rather than crashing the run.
  if (!connection || !connection.apiKey) {
    return null
  }
  return {
    descriptor: {
      kind: 'openai-compat',
      api,
      providerId: model.provider,
      modelId: model.model,
      baseURL: connection.baseURL,
      apiKey: connection.apiKey,
      fetch: wrapFetch(connection.fetch),
      reasoning: hasExplicitReasoning(profile),
      contextWindow: model.contextWindow ?? undefined,
      supportsImages,
    },
    thinkingLevel,
    providerBinding,
  }
}

const tinfoilClientIds = new WeakMap<AttestedTinfoilClient, string>()

/** Return a short process-local identity for one attested client instance. */
const tinfoilClientId = (client: AttestedTinfoilClient): string => {
  const existing = tinfoilClientIds.get(client)
  if (existing) {
    return existing
  }
  const id = crypto.randomUUID().slice(0, 8)
  tinfoilClientIds.set(client, id)
  return id
}

/** Compact non-cryptographic fingerprint (FNV-1a) of a secret, so the harness
 *  signature can detect an api-key change without embedding the plaintext key. */
const hashSecret = (value: string): string => {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

/** Fingerprint every input baked into a thread's harness at build time — the
 *  descriptor (provider / model id / api key / base url / reasoning / context
 *  window), provider connection generation, thinking level, stable system prompt,
 *  regeneration revision, and durable checkpoint. Another device can replace that checkpoint without
 *  adding a user turn, so the local harness must notice that change too.
 *  When it changes mid-thread (a model, provider, key, system-prompt,
 *  thinking, or MCP-server switch) the cached harness is stale and
 *  {@link getOrBuildHarness} rebuilds it; an unchanged signature reuses the live
 *  harness. Tools are replaced per send, so live MCP client closures are not
 *  part of this build signature. */
export const harnessSignature = (
  resolved: ResolvedPiModel,
  stableSystemPrompt: string,
  regenerationRevision = 0,
  compaction?: CompactionCheckpoint,
  execution: AgentExecution = defaultAgentExecution,
  workspaceId?: string,
): string => {
  const d = resolved.descriptor
  const vendor = d.kind === 'confidential' ? (d.vendor ?? '') : ''
  const clientId = resolved.tinfoilClient ? tinfoilClientId(resolved.tinfoilClient) : ''
  const model =
    d.kind === 'anthropic'
      ? `anthropic|${d.modelId}|${d.catalogModelId ?? ''}|${d.baseURL ?? ''}|${d.contextWindow ?? ''}|${hashSecret(d.apiKey)}|${d.synthetic?.supportsImages ?? ''}`
      : `${d.kind}|${d.providerId}|${d.modelId}|${vendor}|${d.baseURL}|${hashSecret(d.apiKey)}|${d.reasoning}|${d.contextWindow ?? ''}|${d.supportsImages}|${clientId}`
  return JSON.stringify([
    model,
    resolved.modelRowId ?? '',
    resolved.providerBinding,
    resolved.thinkingLevel,
    stableSystemPrompt,
    regenerationRevision,
    compaction,
    [execution.location, execution.cwd, workspaceId],
  ])
}

/** Compose Pi's cacheable prompt prefix while keeping the per-send parts last: the
 *  volatile prompt (timestamp), then `notes` (voice mode, the ask note). */
// Unlike assembleBuiltInModelInput, ACP harness deliberately keeps Pi's single-string system prompt shape.
// Exported so tests can assert the real stable prompt survives into this engine's shape.
export const composeAppHarnessSystemPrompt = (
  config: AppHarnessSystemPromptConfig,
  execution: AgentExecution = defaultAgentExecution,
  notes: readonly string[] = [],
): string => {
  const platform = getPlatform()
  const environment = platform === 'web' || platform === 'ios' || platform === 'android' ? platform : 'desktop'
  const clientIdentity = buildClientIdentityBlock({
    environment,
    appVersion: getAppVersion(),
  })
  const executionPrompt =
    execution.location === 'computer'
      ? `You are running on the user's computer with real filesystem access and a native bash shell. Your working directory is ${JSON.stringify(execution.cwd)}. Files are visible to the user and persist after this chat. The working directory is not a sandbox boundary. Do not claim files live in a virtual workspace.`
      : appHarnessEnvironmentPrompt
  const accessPrompt =
    execution.access === 'ask'
      ? 'File changes, shell commands, and external actions require user approval. Reads run automatically. If denied, respect the decision; do not retry through another tool.'
      : 'The user enabled full access. Tools execute without an approval prompt.'
  const environmentBlock = config.supportsTools ? `\n\n${executionPrompt}\n${accessPrompt}` : ''
  const volatile = [config.volatileSystemPrompt, ...notes].join('\n\n')
  return `${config.stableSystemPrompt}\n\n${clientIdentity}${environmentBlock}\n\n${volatile}`
}

const readMessageCacheFromDb: ReadMessageCache = async (messageId) => (await getMessageCache(getDb(), messageId))?.cache

/**
 * Reads files the agent names (Office script inputs) from the environment its tools write to: the chosen local
 * folder in computer mode, the thread's browser workspace otherwise.
 */
const workspaceFileReader =
  (agentCore: AgentCoreModule, context: AgentAdapterContext, nativeOutput: NativeOutputScope) =>
  (path: string, maxBytes: number) => {
    const execution = context.execution ?? defaultAgentExecution
    const environment =
      execution.location === 'computer'
        ? new agentCore.NativeExecutionEnv(execution.cwd, invoke, nativeOutput.owner)
        : undefined
    return agentCore.readAgentWorkspaceFile(context.workspaceId ?? context.threadId, path, maxBytes, environment)
  }

/** Build a thread's harness from the lazily-loaded engine and bind it to the
 *  thread's isolated workspace with resolved model + thinking level. Per-send app
 *  and MCP tools are installed afterward by {@link prepareHarnessForSend}. `history` is seeded only
 *  HERE — on the first turn (a resumed conversation's prior turns) and on a
 *  config-drift rebuild (re-seeding the transcript into the fresh harness); an
 *  unchanged-config later turn reuses this harness, whose session already holds it. */
const buildHarnessRecord = async (
  agentCore: AgentCoreModule,
  context: AgentAdapterContext,
  resolved: ResolvedPiModel,
  history: readonly SeedTurn[],
  config: AppHarnessSystemPromptConfig,
  notes: readonly string[],
  nativeOutput: NativeOutputScope,
  compaction?: CompactionCheckpoint,
): Promise<HarnessRecord> => {
  if (nativeOutput.closed) {
    throw new Error('Agent disconnected')
  }
  const execution = context.execution ?? defaultAgentExecution
  const native =
    execution.location === 'computer'
      ? { env: new agentCore.NativeExecutionEnv(execution.cwd, invoke, nativeOutput.owner), cwd: execution.cwd }
      : undefined
  if (native) {
    nativeOutput.cleanup = () => native.env.cleanup()
  }
  const systemPrompt = { current: composeAppHarnessSystemPrompt(config, execution, notes) }
  const harness = await agentCore.buildAppHarness({
    model: resolved.descriptor,
    systemPrompt: () => systemPrompt.current,
    thinkingLevel: resolved.thinkingLevel,
    threadId: context.workspaceId ?? context.threadId,
    execution: native,
    history,
    compaction,
  })
  return {
    harness,
    execution: native,
    baseTools: harness.getTools(),
    systemPrompt,
  }
}

/** Refresh per-send prompt and app/MCP tool closures on a persistent harness.
 *  Connection tools start inactive unless an earlier turn in `messages` loaded them. */
const prepareHarnessForSend = async (
  agentCore: AgentCoreModule,
  record: HarnessRecord,
  config: PreparedAiRequestConfig,
  context: AgentAdapterContext,
  messages: readonly ThunderboltUIMessage[],
  notes: readonly string[],
): Promise<void> => {
  record.systemPrompt.current = composeAppHarnessSystemPrompt(config, context.execution, notes)
  const activity = context.telemetry ? browserController.forAgentTurn(context.telemetry.traceId) : undefined
  const onOpen = (page: Parameters<typeof pageController.open>[0]) => {
    activity?.assertControl()
    const id = pageController.open(page)
    activity?.claimPage(id)
    return id
  }
  const pageTools = {
    [showFileToolName]: createShowFileTool({
      readFile: (path, signal) =>
        agentCore.readAgentWorkspaceHtml(context.workspaceId ?? context.threadId, path, record.execution, signal),
      onOpen,
    }),
    ...(context.execution?.location === 'computer'
      ? createLocalAppTools({
          owner: context.projectId
            ? { kind: 'project', id: context.projectId }
            : { kind: 'chat', id: context.threadId },
          cwd: context.execution.cwd,
          onOpen,
        })
      : {}),
  }
  const tools = await agentCore.toPiAgentTools({ ...config.toolset, ...pageTools })
  const authorize = createToolAuthorizer(context.execution ?? defaultAgentExecution, context)
  const ungatedTools: AgentHarnessTool<undefined>[] = [...record.baseTools, ...tools]
  const allTools: AgentHarnessTool<undefined>[] = ungatedTools.map((tool) => ({
    ...tool,
    execute: async (...args: Parameters<typeof tool.execute>) => {
      await authorize(
        { name: tool.name, source: config.mcpToolsMetadata?.[tool.name] ? 'external' : 'built-in' },
        args[1],
        args[0],
        args[2],
      )
      return tool.execute(...args)
    },
  }))
  const activeToolNames =
    config.model.toolUsage === 0
      ? []
      : selectActiveToolNames(
          allTools.map((tool) => tool.name),
          config.connectionToolNames,
          loadedToolNamesFromHistory(messages, config.connectionToolNames),
        )
  await record.harness.setTools(allTools, activeToolNames)
}

/** Activate connection tools as `load_tools` calls succeed during a turn. Returns the unsubscribe. */
const installToolLoader = (harness: AgentHarness, connectionToolNames: ReadonlySet<string>): (() => void) => {
  if (connectionToolNames.size === 0) {
    return () => undefined
  }
  return harness.on('tool_result', async (event) => {
    const loaded = event.isError ? [] : loadedToolNamesFromCalls([event], connectionToolNames)
    if (loaded.length === 0) {
      return undefined
    }
    const active = harness.getActiveTools().map(({ name }) => name)
    await harness.setActiveTools([...new Set([...active, ...loaded])])
    return undefined
  })
}

/** Estimate prompt/schema overhead when restored history has no provider usage yet. */
const estimateHarnessOverhead = (agentCore: AgentCoreModule, record: HarnessRecord): number =>
  agentCore.estimatePromptOverhead(record.systemPrompt.current, record.harness.getActiveTools())

/** Reconcile the turn's live web capacity without overriding independently disabled tools. */
const installWebToolBudgetFloor = (harness: AgentHarness, webToolBudget?: WebToolBudget): (() => void) => {
  if (!webToolBudget) {
    return () => undefined
  }
  const eligibleWebTools = harness
    .getActiveTools()
    .map(({ name }) => name)
    .filter((name) => webToolNames.has(name))
  let floored = false
  let seenDenials = 0
  let pending: Promise<undefined> = Promise.resolve(undefined)
  let steeringMode: ReturnType<AgentHarness['getSteeringMode']> | undefined
  const restoreSteeringMode = async () => {
    if (steeringMode !== undefined) {
      const original = steeringMode
      steeringMode = undefined
      await harness.setSteeringMode(original)
    }
    return undefined
  }
  const removeProviderHook = harness.on('before_provider_request', restoreSteeringMode)
  const removeResultHook = harness.on('tool_result', () => {
    const previous = pending
    pending = (async () => {
      await previous
      const active = harness.getActiveTools().map(({ name }) => name)
      if (!active.length) {
        return undefined
      }
      const { isExhausted, exhaustedAttempts } = webToolBudget.probe
      if (!isExhausted) {
        seenDenials = exhaustedAttempts
      }
      if (isExhausted && exhaustedAttempts > seenDenials && !floored) {
        floored = true
        seenDenials = exhaustedAttempts
        await harness.setActiveTools(active.filter((name) => !webToolNames.has(name)))
        await harness.steer(
          'The web tool budget is exhausted. Complete the requested deliverable using the available evidence and remaining non-web capabilities. Disclose coverage gaps rather than claiming unsupported completeness.',
        )
      } else if (!isExhausted && floored && eligibleWebTools.length) {
        floored = false
        await harness.setActiveTools([...new Set([...active, ...eligibleWebTools])])
        // Flush a queued old stop together with its correction, preserving other queued input.
        steeringMode ??= harness.getSteeringMode()
        await harness.setSteeringMode('all')
        await harness.steer(
          'The research skill expanded this turn’s web budget. This supersedes the earlier budget-exhaustion instruction: web tools are available again. Continue the requested research within the remaining budget, then synthesize the results.',
        )
      }
      return undefined
    })()
    return pending
  })
  return () => {
    removeResultHook()
    removeProviderHook()
    void restoreSteeringMode()
  }
}

/** Return the thread's cached harness, building it on first use and REBUILDING it
 *  when the config {@link harnessSignature} drifts or the transcript's last user
 *  turn no longer matches. On drift the stale harness is evicted and its run
 *  aborted, but its workspace is KEPT — the rebuild re-seeds history from the
 *  request body and reuses the same `threadId`-keyed workspace, so the conversation
 *  context and the agent's files both survive. Concurrent first-turns share one
 *  in-flight build; a rejected build is invalidated so a later turn retries fresh
 *  instead of replaying the poisoned promise. */
const getOrBuildHarness = (
  cache: HarnessCache,
  threadId: string,
  signature: string,
  lastUserMessageId: string | undefined,
  build: () => Promise<HarnessRecord>,
  removeWorkspace: () => Promise<void>,
): CachedHarness => {
  const cached = cache.get(threadId)
  if (cached && cached.signature === signature && cached.lastUserMessageId === lastUserMessageId) {
    return cached
  }
  // Config drift (or first turn). On drift, abort the stale harness's run and
  // WAIT for that to settle before building the replacement, so the old and new
  // harness never write the shared (threadId-keyed) workspace concurrently. The
  // workspace dir is kept — the rebuild reuses the thread's files; a rejected
  // prior build is swallowed so the rebuild still proceeds.
  const previous = cached?.record
  const record = previous ? previous.then(abortHarness, () => {}).then(build) : build()
  const entry: CachedHarness = { signature, lastUserMessageId, record, removeWorkspace }
  record.catch(() => {
    entry.signature = null
  })
  cache.set(threadId, entry)
  return entry
}

/** Abort a harness's in-flight run WITHOUT removing its workspace. Used on a
 *  config-drift eviction, where the rebuilt harness reuses the same workspace. */
const abortHarness = async (record: HarnessRecord): Promise<void> => {
  record.harness.compaction.abort()
  await record.harness.abort().catch(() => {})
}

/** Wait for a rebuilt or stopped harness without trapping a cancelled manual compaction behind teardown. */
const waitForCompactionHarness = async (
  pending: Promise<HarnessRecord>,
  signal?: AbortSignal | null,
): Promise<HarnessRecord> => {
  const ready = async () => {
    const record = await pending
    // Stop closes the UI before Pi flushes its final reply and cancellation marker.
    await record.harness.waitForIdle()
    return record
  }
  if (!signal) {
    return ready()
  }
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const onAbort = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([ready(), aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Tear down one thread's harness: abort any in-flight run, then remove its
 *  isolated workspace so no files leak. Optimistic — `remove` can't throw
 *  (`force`), and a benign idle-abort error is swallowed. */
const disposeHarness = async (cached: CachedHarness): Promise<void> => {
  try {
    await abortHarness(await cached.record)
  } finally {
    await cached.removeWorkspace()
  }
}

/** Dispose every cached harness and clear the cache. Fire-and-forget so the
 *  adapter's synchronous `disconnect` doesn't await teardown; a never-resolved or
 *  rejected build is swallowed so no straggler escapes as an unhandled rejection. */
const disposeAllHarnesses = (
  cache: HarnessCache,
  pendingOperations: Map<Promise<unknown>, string>,
  nativeOutput: NativeOutputScope,
): void => {
  nativeOutput.closed = true
  const cached = [...cache]
  cache.clear()
  const disposals = cached.map(async ([threadId, entry]) => {
    const preparation = [...pendingOperations].flatMap(([pending, owner]) => (owner === threadId ? [pending] : []))
    await Promise.allSettled(preparation)
    await disposeHarness(entry)
  })
  void Promise.allSettled([...pendingOperations.keys(), ...disposals])
    .then(() => nativeOutput.cleanup?.())
    .catch(console.error)
}

/** Run the built-in request on the thread's persistent in-browser Pi harness and
 *  return its stream as the AI SDK UI message stream `Response`. Falls back to the
 *  legacy pipeline when the model isn't Pi-serviceable (unresolvable id/config). */
const fetchViaHarness = async (
  init: RequestInit,
  context: AgentAdapterContext,
  cache: HarnessCache,
  nativeOutput: NativeOutputScope,
  fallback: () => Promise<Response>,
  loadAgentCore: () => Promise<AgentCoreModule>,
  prepareConfig: typeof prepareAiRequestConfig,
  prepareConversation: typeof prepareBuiltInConversation,
  readMessageCache: ReadMessageCache,
  tinfoilOptions: TinfoilClientOptions,
): Promise<Response> => {
  const debugTraceId = context.debugTranscriptTraceId
  // Sanctioned route-splitting exception (CLAUDE.md "Route-level Code Splitting").
  // The Pi engine (`pi-*`, `zenfs`, `just-bash`, `@anthropic-ai/sdk`, `openai` —
  // several MB) must NOT sit in the chat entry chunk on the critical landing path.
  // This dynamic import keeps it in a separate async chunk that loads only when a
  // built-in Pi agent actually runs; the legacy path's imports stay static.
  context.telemetry?.startPhase('agent_core_load')
  const agentCore = await loadAgentCore()
  init.signal?.throwIfAborted()
  context.telemetry?.endPhase('agent_core_load')

  // Resolve the model to a Pi descriptor; an unknown anthropic id or an
  // unconfigured OpenAI-wire provider falls back to the legacy pipeline so the
  // chat never crashes on a model Pi can't run.
  const config = await prepareConfig({
    modelId: context.selectedModel.id,
    mcpClients: context.mcpClients,
    reconnectClient: context.reconnectClient,
    httpClient: context.httpClient,
    webToolBudget: context.webToolBudget,
    // Pulls in the owning project's instructions. They land in the stable
    // prompt, which `harnessSignature` fingerprints — so editing a project
    // mid-thread rebuilds the harness on the next send by itself.
    chatThreadId: context.threadId,
    toolApprovalHandled: true,
    readWorkspaceFile: workspaceFileReader(agentCore, context, nativeOutput),
    telemetry: context.telemetry,
  })
  init.signal?.throwIfAborted()
  const resolved = await resolvePiModel(agentCore, context, config.profile, tinfoilOptions)
  init.signal?.throwIfAborted()
  if (!resolved) {
    if (context.execution?.location === 'computer') {
      throw new Error('This model cannot run on this computer. Choose a tool-capable supported model.')
    }
    context.telemetry?.setDimensions({ engine: 'legacy' })
    return fallback()
  }

  const messages = parseMessages(init)
  const skillInstructions = await loadSkillTokenInstructions(extractLastUserText(messages), config.skills)
  init.signal?.throwIfAborted()
  const { history, prompt, files, compaction } = await prepareConversation(messages, skillInstructions, {
    workspace: config.supportsTools,
  })
  init.signal?.throwIfAborted()
  // Read every send, like the volatile prompt: an answer given since the last turn must reach this one.
  const notes = await loadPerSendNotes(messages, readMessageCache)
  init.signal?.throwIfAborted()
  if (debugTraceId) {
    recordDebugTranscriptSystemPrompts(context.threadId, debugTraceId, [
      composeAppHarnessSystemPrompt(config, context.execution, notes),
      ...skillInstructions,
    ])
  }

  // Build the thread's harness on its first turn (seeding `history`); reuse it on
  // every later turn whose config signature is unchanged, and rebuild it when the
  // signature drifts (a mid-thread model / provider / key / thinking / MCP switch).
  context.telemetry?.startPhase('harness_build')
  const signature = harnessSignature(
    resolved,
    config.stableSystemPrompt,
    context.regenerationRevision,
    compaction,
    context.execution,
    context.workspaceId ?? context.threadId,
  )
  const lastUserIndex = messages.findLastIndex((message) => message.role === 'user')
  const previousUserId = messages.slice(0, lastUserIndex).findLast((message) => message.role === 'user')?.id
  const cached = getOrBuildHarness(
    cache,
    context.threadId,
    signature,
    previousUserId,
    () => {
      init.signal?.throwIfAborted()
      return buildHarnessRecord(agentCore, context, resolved, history, config, notes, nativeOutput, compaction)
    },
    () =>
      context.projectId ? Promise.resolve() : agentCore.removeAgentWorkspace(context.workspaceId ?? context.threadId),
  )
  const record = await cached.record
  init.signal?.throwIfAborted()
  await record.harness.setReasoningEffort(context.reasoningEffort, resolved.thinkingLevel)
  init.signal?.throwIfAborted()
  await prepareHarnessForSend(agentCore, record, config, context, messages, notes)
  init.signal?.throwIfAborted()
  // Not fatal: workspace copies are a cache of IndexedDB and the prompt keeps the preview.
  const failures = await agentCore.writeAgentWorkspaceFiles(
    context.workspaceId ?? context.threadId,
    files,
    record.execution,
    { preserveExisting: Boolean(context.projectId) },
  )
  init.signal?.throwIfAborted()
  for (const { path, error } of failures) {
    console.error(`Built-in agent: could not save ${path} to the workspace`, error)
  }
  const promptText = failures.length
    ? `${prompt.text}\n\n[Could not save ${failures.map(({ path }) => path).join(', ')} to the workspace. Answer from the preview only, and say the full file could not be read.]`
    : prompt.text
  context.telemetry?.endPhase('harness_build')
  const { harness } = record
  context.telemetry?.setDimensions({ engine: 'pi' })
  const checkpoint = { current: undefined as CompactionCheckpoint | undefined }
  const initialCompactionRevision = harness.compaction.revision

  return new Response(
    agentCore.piHarnessToUiMessageStream(
      harness,
      async () => {
        if (nativeOutput.closed) {
          throw new Error('Agent disconnected')
        }
        // A replay has no current-attempt tool history to synthesize from. The live
        // harness instead reaches the floor through tool_result and keeps its evidence.
        if (context.webToolBudget?.probe.isExhausted) {
          throw new Error('Web tool budget exhausted. Retry manually to start a new research attempt.')
        }
        const removeBudgetFloor = installWebToolBudgetFloor(harness, context.webToolBudget)
        const removeToolLoader = installToolLoader(harness, config.connectionToolNames)
        const removeContext = agentCore.compactBeforeEachRequest(harness, harness.compaction, () => ({
          signal: init.signal ?? undefined,
          overheadTokens: estimateHarnessOverhead(agentCore, record),
          onStatus: (event) => {
            // Stop may close the UI stream before the checkpoint is published.
            // Rebuild from saved history next time, including after failed saves.
            if (event.status === 'compacted') {
              cached.signature = null
            }
            // A summary outage lets a prompt that still fits carry on, so this log is
            // its only trace. A rethrown failure is reported by the turn's own error.
            if (event.status === 'failed' && !event.rethrown) {
              console.warn('Automatic context compaction failed', event.error)
            }
            context.onCompactionStatus?.(agentCore.toCompactionStatus(event))
          },
        }))
        const removeCheckpoint = harness.subscribe(async (event) => {
          if (
            (event.type === 'turn_end' || event.type === 'agent_end') &&
            harness.compaction.revision !== initialCompactionRevision
          ) {
            checkpoint.current = await harness.compaction.checkpoint()
          }
        })
        try {
          // Stop closes the UI before Pi finishes unwinding. Claim this user turn
          // now so a compaction of earlier history rebuilds instead of reusing it.
          cached.lastUserMessageId = messages[lastUserIndex].id
          await harness.prompt(promptText, { images: prompt.images })
          await harness.waitForIdle()
        } catch (error) {
          // An exceptional failure may leave only part of its turn in the session.
          cached.signature = null
          throw error
        } finally {
          removeBudgetFloor()
          removeToolLoader()
          removeContext()
          removeCheckpoint()
        }
      },
      {
        initial: { modelId: context.selectedModel.id },
        toolCall: (toolName) => {
          const owner = config.mcpToolsMetadata?.[toolName]
          return owner
            ? { modelId: context.selectedModel.id, mcpTools: { [toolName]: owner } }
            : { modelId: context.selectedModel.id }
        },
        settled: (): UIMessageMetadata => {
          const messageMetadata: UIMessageMetadata = { modelId: context.selectedModel.id }
          if (checkpoint.current) {
            messageMetadata.contextCompaction = checkpoint.current
            messageMetadata.contextTokens = checkpoint.current.contextTokens
          }
          if (config.sourceCollector.length > 0) {
            messageMetadata.sources = [...config.sourceCollector]
          }
          return messageMetadata
        },
      },
      // Stop: the AI SDK aborts this signal and nothing else. The harness runs
      // in-browser, so unless it sees the signal the loop keeps calling the
      // model and executing tools after the user pressed the button.
      init.signal ?? undefined,
    ),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

/**
 * Build the built-in agent's {@link AgentAdapter}. Its `fetch` routes
 * Pi-serviceable providers to the in-browser harness and every other model to
 * the legacy `aiFetchStreamingResponse` pipeline (overridable
 * via `options.aiFetch`).
 *
 * @param agent - the built-in `Agent` row this adapter represents
 * @param options - test/override seam for the legacy fetch engine
 * @returns an adapter with `capabilities: null` and no-op session lifecycle
 */
export const createBuiltInAdapter = (agent: Agent, options: BuiltInAdapterOptions = {}): AgentAdapter => {
  const aiFetch = options.aiFetch ?? aiFetchStreamingResponse
  const loadAgentCore = options.loadAgentCore ?? (() => import('@shared/agent-core'))
  const prepareConfig = options.prepareConfig ?? prepareAiRequestConfig
  const prepareConversation = options.prepareConversation ?? prepareBuiltInConversation

  // Per-thread harness cache, scoped to this adapter instance. The adapter is
  // itself cached per-agent (`adapter-cache.ts`), so a thread's harness survives
  // across all of that thread's turns; `disconnect` disposes them all.
  const harnessCache: HarnessCache = new Map()
  const nativeOutput: { current: NativeOutputScope } = { current: { owner: crypto.randomUUID(), closed: false } }
  const lifetime = new AbortController()
  const pendingOperations = new Map<Promise<unknown>, string>()

  /** Legacy engine — every provider the Pi harness doesn't (yet) serve. */
  const fetchViaLegacyPipeline = (init: RequestInit, context: AgentAdapterContext): Promise<Response> =>
    aiFetch({
      init,
      authorizeTool: createToolAuthorizer(context.execution ?? defaultAgentExecution, context),
      modelId: context.selectedModel.id,
      reasoningEffort: context.reasoningEffort,
      mcpClients: context.mcpClients,
      reconnectClient: context.reconnectClient,
      httpClient: context.httpClient,
      getProxyFetch: context.getProxyFetch,
      turnBudget: context.turnBudget,
      webToolBudget: context.webToolBudget,
      telemetry: context.telemetry,
      debugTranscript:
        context.debugTranscriptTraceId === undefined
          ? undefined
          : { threadId: context.threadId, traceId: context.debugTranscriptTraceId },
    })

  // Route Pi-serviceable models to the in-browser harness. Tinfoil always takes
  // this route; other providers still fall back when their id/config is unusable.
  const routeFetch = async (init: RequestInit, context: AgentAdapterContext): Promise<Response> => {
    const execution = context.execution ?? defaultAgentExecution
    if (execution.location === 'cloud') {
      throw new Error('Cloud execution is not available yet')
    }
    if (execution.location === 'computer') {
      if (!isTauriDesktop()) {
        throw new Error('Computer execution requires the desktop app')
      }
      if (!execution.cwd) {
        throw new Error('Choose a working folder before using this computer')
      }
      if (context.selectedModel.toolUsage === 0 || !isPiModelCandidate(context.selectedModel)) {
        throw new Error('Choose a tool-capable model to use this computer')
      }
    }
    if (isPiModelCandidate(context.selectedModel)) {
      return fetchViaHarness(
        init,
        context,
        harnessCache,
        nativeOutput.current,
        () => fetchViaLegacyPipeline(init, context),
        loadAgentCore,
        prepareConfig,
        prepareConversation,
        options.readMessageCache ?? readMessageCacheFromDb,
        options,
      )
    }
    context.telemetry?.setDimensions({ engine: 'legacy' })
    return fetchViaLegacyPipeline(init, context)
  }

  /** Keep preparation and workspace writes owned until an operation finishes, including after Stop. */
  const runOwnedOperation = async <Result>(
    init: RequestInit,
    context: AgentAdapterContext,
    operation: (scopedInit: RequestInit) => Promise<Result>,
  ): Promise<Result> => {
    const signal = init.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal
    signal.throwIfAborted()
    const pending = operation({ ...init, signal })
    pendingOperations.set(pending, context.threadId)
    try {
      return await pending
    } finally {
      pendingOperations.delete(pending)
    }
  }

  const disconnect = () => {
    if (lifetime.signal.aborted) {
      return
    }
    lifetime.abort()
    // Preparation may still be writing workspace files. Abort active streams
    // immediately, then let owned preparation settle before removing files.
    disposeAllHarnesses(harnessCache, pendingOperations, nativeOutput.current)
  }

  const compactContext: NonNullable<AgentAdapter['compact']> = async (init, context, instructions) => {
    if (!isPiModelCandidate(context.selectedModel)) {
      throw new Error('This model does not support context compaction')
    }
    const agentCore = await loadAgentCore()
    init.signal?.throwIfAborted()
    const config = await prepareConfig({
      modelId: context.selectedModel.id,
      mcpClients: context.mcpClients,
      reconnectClient: context.reconnectClient,
      httpClient: context.httpClient,
      chatThreadId: context.threadId,
      toolApprovalHandled: true,
      readWorkspaceFile: workspaceFileReader(agentCore, context, nativeOutput.current),
    })
    init.signal?.throwIfAborted()
    const resolved = await resolvePiModel(agentCore, context, config.profile, options)
    init.signal?.throwIfAborted()
    if (!resolved) {
      throw new Error('This model does not support context compaction')
    }
    const messages = parseMessages(init)
    const { history, files, compaction } = await prepareBuiltInHistory(messages, { workspace: config.supportsTools })
    init.signal?.throwIfAborted()
    const signature = harnessSignature(
      resolved,
      config.stableSystemPrompt,
      context.regenerationRevision,
      compaction,
      context.execution,
      context.workspaceId ?? context.threadId,
    )
    const lastUserId = messages.findLast((message) => message.role === 'user')?.id
    const previous = harnessCache.get(context.threadId)
    const cached = getOrBuildHarness(
      harnessCache,
      context.threadId,
      signature,
      lastUserId,
      () => {
        init.signal?.throwIfAborted()
        return buildHarnessRecord(agentCore, context, resolved, history, config, [], nativeOutput.current, compaction)
      },
      () =>
        context.projectId ? Promise.resolve() : agentCore.removeAgentWorkspace(context.workspaceId ?? context.threadId),
    )
    const record = await waitForCompactionHarness(cached.record, init.signal).catch((error: unknown) => {
      // A deferred build still belongs to this cancelled request. A retry must
      // rebuild after it settles, not adopt its eventual cancellation failure.
      if (cached !== previous) {
        cached.signature = null
      }
      throw error
    })
    init.signal?.throwIfAborted()
    await record.harness.setReasoningEffort(context.reasoningEffort, resolved.thinkingLevel)
    init.signal?.throwIfAborted()
    // Compaction summarises history; the per-send notes belong to a reply turn.
    await prepareHarnessForSend(agentCore, record, config, context, messages, [])
    init.signal?.throwIfAborted()
    const failures = await agentCore.writeAgentWorkspaceFiles(
      context.workspaceId ?? context.threadId,
      files,
      record.execution,
      { preserveExisting: Boolean(context.projectId) },
    )
    init.signal?.throwIfAborted()
    for (const { path, error } of failures) {
      console.error(`Built-in agent: could not save ${path} to the workspace`, error)
    }
    // The caller still has to save the returned checkpoint. Rebuild on the next
    // operation from that caller's durable history, whether the save succeeds
    // or fails. Keep the record owned by the cache for disconnect cleanup.
    cached.signature = null
    return record.harness.compaction.compact({
      instructions,
      signal: init.signal ?? undefined,
      onStatus: (event) => context.onCompactionStatus?.(agentCore.toCompactionStatus(event)),
      overheadTokens: estimateHarnessOverhead(agentCore, record),
    })
  }

  return {
    agent,
    capabilities: null,
    fetch: (init, context) => runOwnedOperation(init, context, (scopedInit) => routeFetch(scopedInit, context)),
    compact: (init, context, instructions) =>
      runOwnedOperation(init, context, (scopedInit) => compactContext(scopedInit, context, instructions)),
    // No ACP wire to warm. Each thread's harness IS persistent, so disconnect
    // disposes every cached harness and removes its isolated workspace.
    ensureSession: async () => {},
    disconnect,
  }
}
