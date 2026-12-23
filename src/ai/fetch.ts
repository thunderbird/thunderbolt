/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { bindModelProvider } from '@/providers/model-connection'
import { loadReasoningCapabilities } from './reasoning-effort'
import { reasoningProviderOptions } from './reasoning-provider-options'
import type { ReasoningEffort } from '@shared/reasoning-effort'
import { assembleBuiltInModelInput, createPromptParts, type BuiltInModelInput } from '@/ai/prompt'
import { loadProjectContextForThread } from '@/projects/load-project-context'
import { createArtifactContextTool } from '@/artifacts/artifact-context-tool'
import { getArtifactContextSnapshot } from '@/artifacts/artifact-context-store'
import { requestMiniAppApproval } from '@/mini-apps/mini-app-approval'
import { chooseEmbeddedSurface, type EmbeddedSurfaceChoice } from '@/ai/embedded-surface'
import { buildMiniAppContextNote, supersedeAppContextResults } from '@/mini-apps/mini-app-context-note'
import { createMiniAppContextTool } from '@/mini-apps/mini-app-context-tool'
import { buildMiniAppPromptSection } from '@/mini-apps/mini-app-prompt'
import { getMiniAppSnapshot, useMiniAppStore } from '@/mini-apps/mini-app-store'
import { buildMiniAppToolsPromptSection, createMiniAppTools, toToolsetName } from '@/mini-apps/mini-app-tools'
import { buildProjectPromptSection } from '@/projects/project-prompt'
import { createProjectSearchTool } from '@/projects/project-search-tool'
import { createSessionHistoryTools } from '@/session-history/tools'
import { createMemoryTools } from '@/memory/tools'
import { getMemoryDocument } from '@/dal/memories'
import { buildMemoryContext } from '@/memory/context'
import { createMemoryMcpAccess, type MemoryMcpAccess } from '@/memory/mcp-access'
import { getMemoryMcpProvider } from '@/memory/providers'
import { getSelectedMemoryConnectionId, type MemoryProviderTarget } from '@/memory/access'
import { createTurnBudget, createTurnBudgetExhaustedError, type TurnBudgetConsumer } from '@/ai/retry-budget'
import type { TurnTelemetry } from '@/ai/turn-telemetry'
import { withProviderResponseTiming } from '@/ai/provider-response-timing'
import { selectMinimalMode, useConfigStore } from '@/api/config-store'
import { useComputerUseStore, isComputerUseCurrent } from '@/computer-use/connection'
import { createComputerUseTools } from '@/computer-use/tools'
import { createLocalFileTools } from '@/local-files/tools'
import { isLocalFilesCurrent, useLocalFilesStore } from '@/local-files/connection'
import { getKnownImageSupport } from '@/ai/image-support'
import { selectOperatorAppName } from '@/lib/branding-selectors'
import type { WebToolBudget } from '@/ai/web-tool-budget'
import { resolveSkillWebToolIntent } from '@/ai/turn-web-budget'
import {
  buildStepOverrides,
  extractTextFromMessages,
  getNudgeMessagesFromProfile,
  hasToolCalls,
  inferenceDefaults,
  isFinalStep,
  shouldRetry,
} from '@/ai/step-logic'
import { getAllSkills, getIntegrationStatus, getModel, getModelProfile, getSettings } from '@/dal'
import { getOrgSkills } from '@/dal/org-skills'
import { toLibrarySkill, unshadowedOrgSkills } from '@/skills/org-skills'
import { getMessageCache } from '@/dal/chat-messages'
import { isOfficeSkillId, isWidgetSkillId } from '@/defaults/skills'
import { getActiveLocale } from '@/i18n/active-locale'
import { extractLastUserText, loadSkillTokenInstructions } from '@/skills/resolve-skill-system-messages'
import { createSkillManagementTools } from '@/skills/skill-management-tools'
import { createSkillTool, selectEnabledSkillDefinitions, type RequestSkillDefinition } from '@/skills/skill-tool'
import { loadPerSendNotes } from './per-send-notes'
import { getDb } from '@/db/database'
import { getLocalSetting } from '@/stores/local-settings-store'
import { hydrateAttachmentsAsFileParts } from '@/lib/attachments'
import { hydrateQuotesAsText } from '@/lib/quotes'
import { appVersionHeader } from '@/lib/app-version'
import { inferenceModelIdHeader } from '@shared/inference-usage'
import { handleAppVersionUnsupported } from '@/lib/app-version-unsupported'
import { handleSessionRejected } from '@/lib/session-rejected'
import { isSsoMode } from '@/lib/auth-mode'
import { getAuthToken } from '@/lib/auth-token'
import { usesLocalProviders } from '@/lib/provider-mode'
import { classifyErrorKind, createChatErrorResponse } from '@/lib/error-utils'
import { fetch as baseFetch } from '@/lib/fetch'
import { isLoopbackHost } from '@/lib/mcp-url-validation'
import { normalizeOpenAiBaseUrl } from '@/lib/openai-base-url'
import { createLiveProxyFetch, type FetchFn } from '@/lib/proxy-fetch'
import { createToolset, getAvailableTools, loadConnectedSearchApis, type ToolCallCache } from '@/lib/tools'
import { recordDebugTranscriptRetry, recordDebugTranscriptSystemPrompts } from '@/debug-transcript/recorder'
import { attemptsMadeFromCompletedRetries, emptyResponseRetryReason } from '@/debug-transcript/retry-metadata'
import type { Model, ModelProfile, Skill, ThunderboltUIMessage, UIMessageMetadata } from '@/types'
import type { SourceMetadata } from '@/types/source'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { HttpClient } from '@/lib/http'
import type { ReadWorkspaceFile } from '@/office/script-inputs'
import { v7 as uuidv7 } from 'uuid'

// Currently @openrouter/ai-sdk-provider is NOT compatible with Vercel AI SDK v5. If you enable this, you will get the following error:
// > [Error] Chat error: – Error: Unhandled chunk type: text-start — run-tools-transformation.ts:275
// OpenRouter is working on a new version of their SDK that is compatible with Vercel AI SDK v5. We'll uncomment this when it's ready.
// import { createOpenRouter } from '@openrouter/ai-sdk-provider'

import {
  APICallError,
  convertToModelMessages,
  createUIMessageStream,
  createUIMessageStreamResponse,
  extractReasoningMiddleware,
  InvalidToolInputError,
  NoSuchToolError,
  smoothStream,
  stepCountIs,
  streamText,
  UnsupportedFunctionalityError,
  wrapLanguageModel,
  type Tool,
  type ToolSet,
} from 'ai'
import type { MCPClient, NamedMCPClient, ReconnectClient } from '@/lib/mcp-provider'
import { getDialedMcpClients, getMcpClientEndpoint } from '@/lib/mcp-client-identity'
import { isMcpDiscoveryError } from '@/lib/mcp-errors'
import { withTimeout } from '@/lib/timeout'
import { smoothStreamWordDelayMs } from '@/chats/chat-throttle'
import type { SkillDefinition } from '@shared/agent-core/skills'
import { isProviderSafeToolName, sanitizeToolPrefix } from '@shared/mcp-tool-names'
import {
  createLoadToolsTool,
  loadedToolNamesFromHistory,
  loadedToolNamesFromSteps,
  loadToolsToolName,
  selectStepActiveToolNames,
} from './load-tools-tool'
import { detectStreamChunk } from './smooth-chunking'
import { createMessageMetadata } from './message-metadata'

/** Wrap fetch to include credentials in SSO mode so session cookies are sent to the backend. */
const fetch: typeof baseFetch = (input, init) =>
  baseFetch(input, isSsoMode() ? { ...init, credentials: 'include' } : init)
fetch.preconnect = baseFetch.preconnect

// Otari supports browser CORS. Keep its delegated key and prompts on the chosen
// gateway, independent of Thunderbolt's backend/proxy or SSO cookie settings.
// SDKs set User-Agent, which Firefox sends and lists in the preflight; Otari's
// CORS allowlist rejects it, so drop it and let the browser send its own.
const otariFetch: FetchFn = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.delete('user-agent')
    return baseFetch(input, { ...init, headers, credentials: 'omit', redirect: 'error' })
  },
  { preconnect: baseFetch.preconnect },
)

/**
 * Wrap a fetch so every request carries the `X-App-Version` header. Only apply
 * to fetches that hit OUR backend (the thunderbolt provider posts direct to
 * `cloudUrl`) — external LLM/MCP upstreams must never receive it.
 *
 * Sending the header means this hop is subject to the version gate, so it must
 * also raise the 426: otherwise a below-minimum client just sees the model call
 * fail with no upgrade blocker. A bare status check is safe here precisely
 * because the target is always our backend.
 */
export const withAppVersionHeader = (base: typeof fetch): typeof fetch => {
  const wrapped: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers)
    for (const [key, value] of Object.entries(appVersionHeader())) {
      headers.set(key, value)
    }
    const response = await base(input, { ...init, headers })
    handleAppVersionUnsupported(response.status)
    await handleSessionRejected(response)
    return response
  }
  wrapped.preconnect = base.preconnect
  return wrapped
}

/**
 * Wrap a fetch so every request names the model row it is for, which the backend resolves before the
 * body's `model`. Only for managed calls: it must never reach an external upstream.
 */
const withModelIdHeader = (base: typeof fetch, modelId: string | undefined): typeof fetch => {
  if (!modelId) {
    return base
  }
  const wrapped: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set(inferenceModelIdHeader, modelId)
    return base(input, { ...init, headers })
  }
  wrapped.preconnect = base.preconnect
  return wrapped
}

export const ollama = createOpenAI({
  baseURL: 'http://localhost:11434/v1',
  // compatibility: 'compatible',
  apiKey: 'ollama',
  fetch,
})

type AiFetchStreamingResponseOptions = {
  reasoningEffort?: ReasoningEffort
  init: RequestInit
  modelId: string
  mcpClients?: NamedMCPClient[]
  reconnectClient?: ReconnectClient
  httpClient: HttpClient
  turnBudget?: TurnBudgetConsumer
  webToolBudget?: WebToolBudget
  telemetry?: TurnTelemetry
  debugTranscript?: { threadId: string; traceId: string }
  /** Returns the current proxy fetch. Production callers pass the getter from
   *  `ProxyFetchProvider` (`useProxyFetchGetter()`); non-React callers (eval
   *  scripts) build a `proxyFetch` directly and wrap it in `() => fn`. */
  getProxyFetch: () => FetchFn
}

/** Longest a send waits for an MCP server to (re)connect and answer discovery
 *  before skipping its tools for the turn. Only a server that accepts the
 *  connection and never answers reaches it. */
const defaultMcpReconnectTimeoutMs = 3_000

/**
 * Merge every enabled MCP server's tools into `toolset` (mutated in place and
 * returned alongside a human-readable summary). Each tool is namespaced
 * `<prefix>_<toolName>` where `prefix` is the server name sanitized via
 * {@link sanitizeToolPrefix} — so two servers that both expose `list_services`
 * stay distinct and the model knows which server owns each tool. Servers whose
 * names sanitize to the same prefix are disambiguated by probing upward
 * (`render`, `render_2`, …); each final prefix is reserved, so a later server
 * that itself sanitizes to a generated prefix (`render_2`) is bumped again.
 *
 * An expected discovery failure (a dropped session, a 4xx/5xx, a network error)
 * reconnects the server and retries discovery once within the same send, so an
 * expired idle session doesn't cost the model its tools for a turn. A server
 * still connecting when the send starts (first connect or reconnect) arrives with
 * that connect instead of a client. Either wait, including the discovery that
 * follows it, is bounded per server by `reconnectTimeoutMs` (default
 * {@link defaultMcpReconnectTimeoutMs}); past it the server is skipped for this
 * turn while the connect carries on. The first discovery on a connected client
 * is not bounded, so a slow but healthy server isn't cut off. A failed connect,
 * or a second discovery failure on the fresh client, skips the server too; the
 * second failure is only logged, since the reconnect already cleared the
 * provider's error. Servers are discovered in parallel, so the send waits for
 * the slowest one rather than the sum, and merged in order.
 * Programming errors propagate, unless the server's wait has already timed out.
 * After prefixing, a name that still collides with an already-registered tool is
 * skipped (first-registered wins) as a safety net. The returned `summary` lists
 * `- <prefix>: <tool>, <tool>, …` per server (undefined when no connection tools
 * were added), injected into the system prompt so the model can load tools by name.
 *
 * `connectionToolNames` lists every merged tool except memory-provider tools,
 * which stay active and are returned in `memoryTools`. `load_tools` is reserved:
 * no MCP tool may take that name, so the caller can register it afterwards.
 *
 * Also returns `mcpTools`, mapping each namespaced tool name (`<prefix>_<tool>`)
 * to its owning server's `{ name, url }` plus the bare `toolName`. This is the
 * only place that knows the exact name→server ownership (it builds the names and
 * skips collisions), so it rides on the assistant message metadata to let chat
 * history resolve a `dynamic-tool` part back to its server's display name, url,
 * and icon by exact lookup — no display-time prefix heuristics. Only tools that
 * actually merged are included. Injectable for unit tests.
 */
export const mergeMcpTools = async (
  toolset: Record<string, Tool>,
  mcpClients: NamedMCPClient[],
  reconnectClient: ReconnectClient,
  {
    reconnectTimeoutMs = defaultMcpReconnectTimeoutMs,
    memoryAccess,
  }: { reconnectTimeoutMs?: number; memoryAccess?: MemoryMcpAccess } = {},
): Promise<{
  toolset: Record<string, Tool>
  summary?: string
  mcpTools: UIMessageMetadata['mcpTools']
  connectionToolNames: ReadonlySet<string>
  memoryTools: Record<string, MemoryProviderTarget>
}> => {
  const takenPrefixes = new Set<string>()
  const mcpServerEntries: string[] = []
  const mcpTools: NonNullable<UIMessageMetadata['mcpTools']> = {}
  const memoryTools: Record<string, MemoryProviderTarget> = {}
  type DiscoveredTools = { url: string; tools: Awaited<ReturnType<MCPClient['tools']>> }
  const emptyDiscovery = (url: string): DiscoveredTools => ({ url, tools: {} })

  /** Prefix and merge one server's tools, recording each into `mcpTools` and
   *  returning the names added. */
  const addTools = (
    prefix: string,
    server: { id: string; name: string; url: string },
    tools: Awaited<ReturnType<MCPClient['tools']>>,
  ): string[] => {
    const added: string[] = []
    for (const [name, tool] of Object.entries(tools)) {
      const prefixedName = `${prefix}_${name}`
      // The name reaches the system prompt, so a server can't be allowed to put arbitrary text there.
      if (!isProviderSafeToolName(prefixedName)) {
        console.warn(`MCP tool ${JSON.stringify(name)} from "${server.name}" has an invalid name and was skipped`)
        continue
      }
      if (toolset[prefixedName] || prefixedName === loadToolsToolName) {
        console.warn(`MCP tool "${prefixedName}" from "${server.name}" conflicts with an existing tool and was skipped`)
        continue
      }
      toolset[prefixedName] = getMemoryMcpProvider(server.url)
        ? memoryAccess!.protectTool(server, tool as Tool)
        : (tool as Tool)
      if (getMemoryMcpProvider(server.url)) {
        memoryTools[prefixedName] = { id: server.id, url: server.url }
      }
      mcpTools[prefixedName] = { name: server.name, url: server.url, toolName: name }
      added.push(prefixedName)
    }
    return added
  }

  /** Reserve a unique prefix for `serverName`, probing upward on collision. */
  const reservePrefix = (serverName: string): string => {
    const basePrefix = sanitizeToolPrefix(serverName)
    let prefix = basePrefix
    let suffix = 2
    while (takenPrefixes.has(prefix)) {
      prefix = `${basePrefix}_${suffix}`
      suffix++
    }
    takenPrefixes.add(prefix)
    return prefix
  }

  const canDiscover = async (entry: Pick<NamedMCPClient, 'id' | 'url'>) =>
    !getMemoryMcpProvider(entry.url) || Boolean(await memoryAccess?.isAllowed(entry))

  /** Classify the transport that will actually receive calls, not an older server-row snapshot. */
  const discoverClient = async (
    entry: Pick<NamedMCPClient, 'id' | 'url'>,
    client: MCPClient,
  ): Promise<DiscoveredTools> => {
    const url = getMcpClientEndpoint(client) ?? entry.url
    if (!(await canDiscover({ id: entry.id, url }))) {
      return emptyDiscovery(url)
    }
    return { url, tools: await client.tools() }
  }

  /** Wait for a connect, then rediscover only within that fresh client's own endpoint policy. */
  const discoverOnConnect = async (
    entry: Pick<NamedMCPClient, 'id' | 'name' | 'url'>,
    connecting: Promise<MCPClient | null>,
  ): Promise<DiscoveredTools> => {
    const fresh = await connecting
    if (!(await canDiscover(entry))) {
      return emptyDiscovery(entry.url)
    }
    if (!fresh) {
      console.warn(`MCP server "${entry.name}" did not connect; skipping its tools for this send`)
      return emptyDiscovery(entry.url)
    }
    try {
      return await discoverClient(entry, fresh)
    } catch (err) {
      if (!isMcpDiscoveryError(err)) {
        throw err
      }
      console.warn(
        `MCP tool discovery failed for "${entry.name}" after reconnect; skipping its tools for this send`,
        err,
      )
      return emptyDiscovery(getMcpClientEndpoint(fresh) ?? entry.url)
    }
  }

  /** {@link discoverOnConnect} under one bound, so a server that reconnects but
   *  never answers discovery can't hold up the send. `withTimeout` warns when it
   *  fires; the connect keeps running for the next send. */
  const discoverAfterConnect = async (entry: NamedMCPClient, connecting: Promise<MCPClient | null>) =>
    (await withTimeout(
      discoverOnConnect(entry, connecting),
      reconnectTimeoutMs,
      `MCP connect and discovery for ${entry.name}`,
    )) ?? emptyDiscovery(entry.url)

  const discover = async (entry: NamedMCPClient) => {
    if (!(await canDiscover(entry))) {
      return emptyDiscovery(entry.url)
    }
    if (!entry.client) {
      return discoverAfterConnect(entry, entry.connecting)
    }
    try {
      return await discoverClient(entry, entry.client)
    } catch (err) {
      if (!isMcpDiscoveryError(err)) {
        throw err
      }
      if (!(await canDiscover(entry))) {
        return emptyDiscovery(entry.url)
      }
      console.warn(`MCP tool discovery failed for "${entry.name}"; reconnecting and retrying once`, err)
      return discoverAfterConnect(entry, reconnectClient(entry.client, err))
    }
  }

  // Prefixes are reserved in order before discovery runs in parallel, then
  // tools merge in that same order so collisions resolve first-registered-wins.
  const servers = mcpClients.map((entry) => ({ entry, prefix: reservePrefix(entry.name) }))
  const discovered = await Promise.all(servers.map(({ entry }) => discover(entry)))
  for (const [i, { entry, prefix }] of servers.entries()) {
    const { url, tools } = discovered[i]
    const isMemoryProvider = Boolean(getMemoryMcpProvider(url))
    if (isMemoryProvider && !(await memoryAccess?.isAllowed({ id: entry.id, url }))) {
      continue
    }
    const added = addTools(prefix, { id: entry.id, name: entry.name, url }, tools)
    // Memory-provider tools stay active, so they are not listed for loading.
    if (added.length > 0 && !isMemoryProvider) {
      mcpServerEntries.push(`- ${prefix}: ${added.join(', ')}`)
    }
  }

  const connectionToolNames = new Set(Object.keys(mcpTools).filter((name) => !memoryTools[name]))
  return {
    toolset,
    summary: mcpServerEntries.length > 0 ? mcpServerEntries.join('\n') : undefined,
    mcpTools: Object.keys(mcpTools).length > 0 ? mcpTools : undefined,
    connectionToolNames,
    memoryTools,
  }
}

/** Raw OpenAI-compatible connection for a model: the three knobs every
 *  OpenAI-wire provider construction needs ({@link createModel} for the legacy
 *  Vercel SDK, the in-browser Pi harness for the built-in agent). `fetch` is the
 *  provider-specific app fetch — the platform/toggle-aware fetch for
 *  `openai`/`openrouter` and non-loopback `custom` URLs, device-direct fetch
 *  for loopback Custom models, or the SSO-aware fetch for `thunderbolt`. */
export type OpenAiCompatConnection = {
  baseURL: string
  apiKey: string
  fetch: FetchFn
}

/**
 * Resolve the raw OpenAI-compatible connection for a model, mirroring the
 * per-provider construction in {@link createModel}. Returns `null` for providers
 * the OpenAI wire doesn't serve (`anthropic` has its own SDK; `tinfoil` runs only
 * through the Pi harness) or when required config is missing (no api key / url).
 *
 * Centralizes the intricate `thunderbolt` SSO-fetch logic so the legacy and Pi
 * paths can't drift.
 *
 * @param modelConfig - the model whose connection to resolve
 * @param getProxyFetch - lazily resolved platform/toggle-aware fetch
 * @param backendFetch - transport for authenticated backend requests
 * @returns the connection, or `null` when unsupported/unconfigured
 */
export const resolveOpenAiCompatConnection = (
  modelConfig: Pick<Model, 'provider' | 'apiKey' | 'url'> & { id?: string },
  getProxyFetch: () => FetchFn,
  backendFetch: FetchFn = fetch,
): OpenAiCompatConnection | null => {
  switch (modelConfig.provider) {
    case 'thunderbolt': {
      const cloudUrl = getLocalSetting('cloudUrl')
      if (usesLocalProviders(cloudUrl)) {
        return null
      }
      const token = getAuthToken() || 'thunderbolt'
      // See the `thunderbolt` case in createModel for the SSO/token rationale:
      // SSO web has no bearer token (cookie auth), so strip the placeholder
      // Authorization and send credentials; Tauri SSO keeps its real bearer.
      const sso = isSsoMode()
      const hasRealToken = Boolean(getAuthToken())
      const ssoFetch: typeof fetch = Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers)
          if (!hasRealToken) {
            headers.delete('authorization')
          }
          return backendFetch(input, { ...init, headers, credentials: 'include' })
        },
        { preconnect: backendFetch.preconnect },
      )
      const providerFetch: FetchFn = withModelIdHeader(
        withAppVersionHeader(sso ? ssoFetch : backendFetch),
        modelConfig.id,
      )
      return { baseURL: cloudUrl, apiKey: token, fetch: providerFetch }
    }
    case 'openai':
      return modelConfig.apiKey
        ? {
            baseURL: 'https://api.openai.com/v1',
            apiKey: modelConfig.apiKey,
            fetch: createLiveProxyFetch(getProxyFetch),
          }
        : null
    case 'otari':
      return modelConfig.url && modelConfig.apiKey
        ? {
            baseURL: normalizeOpenAiBaseUrl(modelConfig.url),
            apiKey: modelConfig.apiKey,
            fetch: otariFetch,
          }
        : null
    case 'custom': {
      if (!modelConfig.url) {
        return null
      }
      // Loopback always stays device-direct through src/lib/fetch.ts. Other
      // Custom URLs use native HTTP on Tauri with Use Cloud Proxy off, or the
      // hosted proxy (and its SSRF checks) on web or with the toggle on.
      const baseURL = normalizeOpenAiBaseUrl(modelConfig.url)
      const hostname = URL.canParse(baseURL) ? new URL(baseURL).hostname : ''
      const providerFetch: FetchFn = isLoopbackHost(hostname) ? baseFetch : createLiveProxyFetch(getProxyFetch)
      return { baseURL, apiKey: modelConfig.apiKey ?? '', fetch: providerFetch }
    }
    case 'openrouter':
      return modelConfig.apiKey
        ? {
            baseURL: 'https://openrouter.ai/api/v1',
            apiKey: modelConfig.apiKey,
            fetch: createLiveProxyFetch(getProxyFetch),
          }
        : null
    default:
      return null
  }
}

/**
 * Derive a native Messages connection from Thunderbolt's shared auth policy.
 * Anthropic SDKs send `x-api-key`; the backend instead expects the same
 * bearer/cookie credential used by the OpenAI-compatible managed route.
 */
export const resolveManagedAnthropicConnection = (
  modelConfig: Model,
  getProxyFetch: () => FetchFn,
  client: 'anthropic-sdk' | 'ai-sdk' = 'anthropic-sdk',
  backendFetch: FetchFn = fetch,
): OpenAiCompatConnection => {
  const connection = resolveOpenAiCompatConnection(modelConfig, getProxyFetch, backendFetch)
  if (!connection) {
    throw new Error('No connection resolved for managed Anthropic model')
  }
  const managedFetch: FetchFn = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const apiKey = headers.get('x-api-key')
      headers.delete('x-api-key')
      if (apiKey && apiKey !== 'thunderbolt') {
        headers.set('Authorization', `Bearer ${apiKey}`)
      } else {
        headers.delete('Authorization')
      }
      return connection.fetch(input, { ...init, headers })
    },
    { preconnect: connection.fetch.preconnect },
  )
  const sdkPath = client === 'ai-sdk' ? '/v1' : ''
  return {
    baseURL: `${connection.baseURL.replace(/\/$/, '')}/chat${sdkPath}`,
    apiKey: connection.apiKey,
    fetch: managedFetch,
  }
}

export const createModel = async (inputModel: Model, getProxyFetch: () => FetchFn, telemetry?: TurnTelemetry) => {
  const { model: modelConfig, wrapFetch: bindFetch } = await bindModelProvider(inputModel)
  const wrapFetch = (transport: FetchFn) => withProviderResponseTiming(bindFetch(transport), () => telemetry)
  // Resolve transports lazily so cloudUrl and proxy_enabled changes are picked
  // up. Managed models use backend auth; own-key models use platform/toggle
  // routing, except loopback Custom models, which always stay device-direct.
  switch (modelConfig.provider) {
    case 'thunderbolt': {
      if (modelConfig.vendor === 'anthropic') {
        const connection = resolveManagedAnthropicConnection(modelConfig, getProxyFetch, 'ai-sdk')
        const provider = createAnthropic({
          ...connection,
          fetch: withProviderResponseTiming(connection.fetch, () => telemetry),
        })
        return provider(modelConfig.model)
      }
      // SSO web flow authenticates via session cookies — the SSO callback is a
      // browser redirect, not an XHR, so `set-auth-token` never reaches the
      // client and getAuthToken() returns null.  The AI SDKs require an apiKey
      // to initialize, so we keep the placeholder 'thunderbolt' but strip the
      // resulting invalid Authorization header — otherwise Better Auth's bearer
      // plugin would try the placeholder first and 401 before falling back to
      // the cookie.
      //
      // Tauri desktop SSO uses a loopback server that returns a real bearer
      // token (stored via setAuthToken).  In that case we must keep the
      // Authorization header because WKWebView can't send cross-origin cookies.
      // The connection (baseURL/apiKey/SSO-fetch) lives in
      // resolveOpenAiCompatConnection so the Pi harness reuses the same logic.
      const conn = resolveOpenAiCompatConnection(modelConfig, getProxyFetch)
      if (!conn) {
        throw new Error('No connection resolved for thunderbolt provider')
      }
      const { baseURL, apiKey } = conn
      const providerFetch = wrapFetch(conn.fetch)
      // OpenAI-vendor thunderbolt models use createOpenAI with .chat() to force Chat Completions API
      // (AI SDK 5 defaults createOpenAI to Responses API which our backend doesn't support)
      if (modelConfig.vendor === 'openai') {
        const provider = createOpenAI({ baseURL, apiKey, fetch: providerFetch })
        return provider.chat(modelConfig.model)
      }
      const provider = createOpenAICompatible({
        name: 'thunderbolt',
        baseURL,
        apiKey,
        fetch: providerFetch,
      })
      return provider(modelConfig.model)
    }
    case 'anthropic': {
      // Anthropic uses native HTTP on Tauri with Use Cloud Proxy off, otherwise
      // the hosted proxy forwards x-api-key separately from backend session auth.
      const anthropic = createAnthropic({
        apiKey: modelConfig.apiKey || '',
        // Native HTTP always sends an Origin, so Anthropic requires this opt-in there too.
        headers: { 'anthropic-dangerous-direct-browser-access': 'true' },
        fetch: wrapFetch(createLiveProxyFetch(getProxyFetch)),
      })
      return anthropic(modelConfig.model)
    }
    case 'openai': {
      const conn = resolveOpenAiCompatConnection(modelConfig, getProxyFetch)
      if (!conn) {
        throw new Error('No API key provided')
      }
      const openai = createOpenAI({
        apiKey: conn.apiKey,
        fetch: wrapFetch(conn.fetch),
      })
      return openai(modelConfig.model)
    }
    case 'otari':
    case 'custom': {
      const conn = resolveOpenAiCompatConnection(modelConfig, getProxyFetch)
      if (!conn) {
        throw new Error(`No URL provided for ${modelConfig.provider} provider`)
      }
      // `conn.baseURL` and `conn.fetch` already carry the `/v1` normalization
      // and the loopback-vs-proxy dispatch (see resolveOpenAiCompatConnection).
      // Both the legacy path here and the Pi path in `resolvePiModel` read
      // through the same connection object, so their upstream URL + transport
      // stay in lockstep by construction.
      const openaiCompatible = createOpenAICompatible({
        name: modelConfig.provider,
        baseURL: conn.baseURL,
        apiKey: conn.apiKey || undefined,
        fetch: wrapFetch(conn.fetch),
      })
      return openaiCompatible(modelConfig.model)
    }
    case 'openrouter': {
      const conn = resolveOpenAiCompatConnection(modelConfig, getProxyFetch)
      if (!conn) {
        throw new Error('No API key provided')
      }
      // Using OpenAI-compatible approach until @openrouter/ai-sdk-provider supports Vercel AI SDK v5
      // https://github.com/OpenRouterTeam/ai-sdk-provider/pull/77
      const openrouter = createOpenAICompatible({
        name: 'openrouter',
        baseURL: conn.baseURL,
        apiKey: conn.apiKey,
        fetch: wrapFetch(conn.fetch),
      })
      return openrouter(modelConfig.model)
    }
    default:
      throw new Error(`Unsupported provider: ${modelConfig.provider}`)
  }
}

export type PreparedAiRequestConfig = {
  readonly model: Model
  readonly profile: ModelProfile | null
  readonly supportsTools: boolean
  readonly sourceCollector: SourceMetadata[]
  readonly toolset: Record<string, Tool>
  readonly skills: readonly RequestSkillDefinition[]
  readonly mcpToolsMetadata: UIMessageMetadata['mcpTools']
  /** MCP connection tools: registered in `toolset` but inactive until `load_tools` loads them. */
  readonly connectionToolNames: ReadonlySet<string>
  readonly stableSystemPrompt: string
  /** Per-send tail of the system prompt: the date/time, plus the open Mini App's
   *  current view when that is the surface the model is answering about. */
  readonly volatileSystemPrompt: string
  /** Which embedded surface `get_app_context` describes this send, if any. */
  readonly embeddedSurface: EmbeddedSurfaceChoice
}

export type PrepareAiRequestConfigOptions = {
  readonly modelId: string
  readonly mcpClients?: NamedMCPClient[]
  readonly reconnectClient?: ReconnectClient
  readonly httpClient: HttpClient
  readonly webToolBudget?: WebToolBudget
  /** Thread being sent to. Resolves the owning project's instructions into the
   *  stable system prompt; omit for non-thread callers. */
  readonly chatThreadId?: string
  /** The built-in agent's workspace, where the Office tool looks for an input after the thread's files. The
   *  legacy pipeline has no workspace and passes none. */
  readonly readWorkspaceFile?: ReadWorkspaceFile
  readonly telemetry?: TurnTelemetry
}

/** Register progressive skill loading only for models that support tools. `loadedSkills` collects what it returned. */
export const addSkillTool = (
  toolset: Record<string, Tool>,
  skills: readonly RequestSkillDefinition[],
  supportsTools: boolean,
  webToolBudget?: WebToolBudget,
  loadedSkills?: Set<string>,
): Record<string, Tool> => {
  if (supportsTools) {
    toolset.skill = createSkillTool(
      skills,
      (name) => {
        webToolBudget?.promote(resolveSkillWebToolIntent(name))
      },
      loadedSkills,
    )
  }
  return toolset
}

/**
 * Select skills disclosed in the built-in model's system prompt.
 *
 * Tool-capable models receive every enabled skill, the Office skills only with
 * `offersOfficeSkills`, while non-tool models only receive widget rendering
 * contracts inline.
 */
export const selectPromptSkillDefinitions = (
  skills: readonly Skill[],
  supportsTools: boolean,
  offersOfficeSkills = false,
): SkillDefinition[] =>
  selectEnabledSkillDefinitions(
    supportsTools ? skills : skills.filter(({ id }) => isWidgetSkillId(id)),
    offersOfficeSkills,
  )

/** Load model/profile/settings and build one send's app + MCP tools and prompt. */
export const prepareAiRequestConfig = async ({
  modelId,
  mcpClients = [],
  reconnectClient = async () => null,
  httpClient,
  webToolBudget,
  chatThreadId,
  readWorkspaceFile,
  telemetry,
}: PrepareAiRequestConfigOptions): Promise<PreparedAiRequestConfig> => {
  telemetry?.startPhase('request_config')
  const db = getDb()
  const settings = await getSettings(db, {
    preferred_name: '',
    location_name: '',
    location_lat: '',
    location_lng: '',
    distance_unit: 'imperial',
    temperature_unit: 'f',
    time_format: '12h',
    currency: 'USD',
    integrations_do_not_ask_again: false,
    experimental_feature_tasks: false,
    integrations_pro_is_enabled: false,
    memory_provider: 'builtin',
    session_history_enabled: false,
  })
  const integrationStatus = await getIntegrationStatus(db)
  const model = await getModel(db, modelId)
  if (!model) {
    throw new Error('Model not found')
  }
  const profile = await getModelProfile(db, modelId)
  // The built-in agent also loads the org's skills; a member's own skill keeps its slug and its name.
  const personalSkills = await getAllSkills(db)
  const storedSkills = [
    ...personalSkills,
    ...unshadowedOrgSkills(personalSkills, (await getOrgSkills(db)).map(toLibrarySkill)),
  ]
  telemetry?.endPhase('request_config')
  const supportsTools = model.toolUsage !== 0
  // Minimal mode offers no `skill` tool, so the widget contracts it keeps are
  // inlined into the prompt (as for non-tool models) instead of loaded on demand.
  const loadsSkillsByTool = supportsTools && !selectMinimalMode(useConfigStore.getState().config)
  // The Office skills teach `run_office_script`, which only tool-capable models get, and arrive through the `skill`
  // tool. Without both, the prompt, the tool and a `/office-…` token must not offer them.
  const skills = selectEnabledSkillDefinitions(storedSkills, loadsSkillsByTool)
  const officeSkills = skills.filter(({ id }) => isOfficeSkillId(id)).map(({ name }) => name)
  // Skills the `skill` tool returned in this send, so a failed Office script does not ask for one again.
  const loadedSkills = new Set<string>()
  // Loaded before the toolset so the cross-chat search tool can be registered
  // conditionally alongside the other app tools.
  const projectContext = await loadProjectContextForThread(db, chatThreadId)
  const sourceCollector = webToolBudget?.sourceCollector ?? []
  const toolCallCache: ToolCallCache = new Map()
  const availableTools = supportsTools
    ? await getAvailableTools(
        httpClient,
        sourceCollector,
        { settings, integrationStatus, ...(await loadConnectedSearchApis(db)) },
        webToolBudget?.priorSources,
        { chatThreadId, readWorkspaceFile, skills: officeSkills, loadedSkills },
      )
    : []
  const appToolset = addSkillTool(
    createToolset(availableTools, toolCallCache, webToolBudget),
    skills,
    loadsSkillsByTool,
    webToolBudget,
    loadedSkills,
  )
  // The local controller is opt-in, device-local and only callable from a live chat.
  const computerConnection = useComputerUseStore.getState().connection
  if (loadsSkillsByTool && chatThreadId && computerConnection && isComputerUseCurrent(computerConnection.generation)) {
    Object.assign(
      appToolset,
      createComputerUseTools({
        chatThreadId,
        connection: computerConnection,
        allowScreenshots: getKnownImageSupport(model) === 'supported',
      }),
    )
  }
  const localFiles = useLocalFilesStore.getState().grant
  if (loadsSkillsByTool && chatThreadId && localFiles && isLocalFilesCurrent(localFiles.generation, chatThreadId)) {
    Object.assign(appToolset, createLocalFileTools({ chatThreadId, grant: localFiles }))
  }
  // Editing the library goes through the same gate as reading it: a model that can load skills by tool, outside
  // minimal mode, in a chat that can show the confirmation.
  if (loadsSkillsByTool && chatThreadId) {
    Object.assign(appToolset, createSkillManagementTools({ db, chatThreadId }))
  }
  const memoryAccess = createMemoryMcpAccess(
    db,
    chatThreadId,
    settings.memoryProvider,
    await getSelectedMemoryConnectionId(
      db,
      settings.memoryProvider,
      getDialedMcpClients(mcpClients),
      mcpClients.filter(({ client }) => !client),
    ),
  )
  const memoryAllowed = await memoryAccess.isAllowed()
  if (supportsTools && memoryAllowed && chatThreadId) {
    Object.assign(appToolset, createMemoryTools({ db, currentThreadId: chatThreadId }))
  }
  const sessionHistoryThreadId = supportsTools && settings.sessionHistoryEnabled ? chatThreadId : undefined
  if (sessionHistoryThreadId) {
    Object.assign(appToolset, createSessionHistoryTools({ db, currentThreadId: sessionHistoryThreadId }))
  }
  // Session recall already reaches project chats, so the project search only
  // fills in while Reference earlier chats is off.
  const hasSearchableChats =
    !sessionHistoryThreadId && supportsTools && (projectContext?.siblingThreadIds.length ?? 0) > 0
  if (hasSearchableChats && projectContext) {
    appToolset.search_project_chats = createProjectSearchTool({
      db,
      projectName: projectContext.prompt.name,
      threadIds: projectContext.siblingThreadIds,
      titleByThreadId: projectContext.titleByThreadId,
    })
  }
  // Mini App context is a tool for the same reason cross-chat recall is: the
  // app's state changes on every click, and injecting it would invalidate the
  // cacheable stable prompt on every send. Registered only while an app is open.
  const miniAppSnapshot = getMiniAppSnapshot()
  const miniApp = miniAppSnapshot.app
  // One tool name for both embedded surfaces — see `chooseEmbeddedSurface` for
  // which one it describes when both are open, and why that is a rule rather
  // than a condition.
  const artifactSnapshot = getArtifactContextSnapshot()
  const surface = chooseEmbeddedSurface({
    miniAppOpenedAt: miniApp ? miniAppSnapshot.openedAt : null,
    artifactOpenedAt: artifactSnapshot.openedAt,
    hasArtifactTitle: artifactSnapshot.title !== null,
  })
  // Reads the frame live rather than a cache, so state the user changed a
  // moment ago is in the answer with no notification needed.
  const readMiniAppContext = () => useMiniAppStore.getState().requestContext?.() ?? Promise.resolve(null)
  if (supportsTools && surface === 'artifact') {
    appToolset.get_app_context = createArtifactContextTool({ getSnapshot: getArtifactContextSnapshot })
  } else if (supportsTools && surface === 'mini-app') {
    appToolset.get_app_context = createMiniAppContextTool({
      getSnapshot: getMiniAppSnapshot,
      requestContext: readMiniAppContext,
    })
  }
  // The view also goes into the volatile system prompt on every send, because a
  // tool is only as fresh as the model's decision to call it — see
  // `mini-app-context-note.ts`. Started here so the frame round trip overlaps
  // MCP discovery below instead of adding to it.
  const miniAppContextPromise = supportsTools && surface === 'mini-app' && miniApp ? readMiniAppContext() : null
  // Tools the app declares over the bridge. Merged the same way MCP tools are
  // (prefixed, conflicts skipped) since both are externally-defined toolsets we
  // discover at runtime.
  const { invokeTool } = useMiniAppStore.getState()
  // Approvals are queued on the chat that provoked them, so the request needs
  // the thread id — a global queue showed one chat's prompt over another's.
  const miniAppTools =
    supportsTools && miniApp && invokeTool && chatThreadId
      ? createMiniAppTools({
          app: miniApp,
          tools: miniAppSnapshot.tools,
          invoke: invokeTool,
          requestApproval: (tool, args) => requestMiniAppApproval({ chatThreadId, app: miniApp, tool, args }),
        })
      : {}
  // Tracked, not just counted: a tool skipped for a name conflict is not
  // callable, and advertising it in the prompt anyway had the model calling a
  // name that was never registered.
  const registeredMiniAppTools = new Set<string>()
  for (const [name, miniAppTool] of Object.entries(miniAppTools)) {
    if (appToolset[name]) {
      console.warn(`Mini App tool "${name}" conflicts with an existing tool and was skipped`)
      continue
    }
    appToolset[name] = miniAppTool
    registeredMiniAppTools.add(name)
  }
  telemetry?.startPhase('mcp_discovery')
  const merged = supportsTools
    ? await mergeMcpTools(appToolset, mcpClients, reconnectClient, { memoryAccess })
    : {
        toolset: appToolset,
        summary: undefined,
        mcpTools: undefined,
        connectionToolNames: new Set<string>(),
        memoryTools: {},
      }
  telemetry?.endPhase('mcp_discovery')
  if (merged.connectionToolNames.size > 0) {
    merged.toolset[loadToolsToolName] = createLoadToolsTool(merged.connectionToolNames)
  }
  const miniAppContextNote =
    miniAppContextPromise && miniApp ? buildMiniAppContextNote(miniApp, await miniAppContextPromise) : null

  const integrationStatuses = [
    integrationStatus.googleConnected && !integrationStatus.googleEnabled ? 'GOOGLE_DISABLED' : null,
    integrationStatus.microsoftConnected && !integrationStatus.microsoftEnabled ? 'MICROSOFT_DISABLED' : null,
    settings.integrationsDoNotAskAgain ? 'PROMPTS_DISABLED' : null,
  ].filter((status): status is string => status !== null)
  const memoryStillAllowed = await memoryAccess.isAllowed()
  if (!memoryStillAllowed) {
    delete merged.toolset.read_memory
    delete merged.toolset.save_memory
  }
  const selectedMemoryToolNames: string[] = []
  for (const [name, provider] of Object.entries(merged.memoryTools)) {
    // Reconcile routing again after parallel discovery; queued calls also enforce it live.
    if (!memoryStillAllowed && (await memoryAccess.isAllowed(provider))) {
      selectedMemoryToolNames.push(name)
    } else {
      delete merged.toolset[name]
      if (merged.mcpTools) {
        delete merged.mcpTools[name]
      }
    }
  }
  if (merged.mcpTools && Object.keys(merged.mcpTools).length === 0) {
    merged.mcpTools = undefined
  }
  const memorySection =
    chatThreadId && memoryStillAllowed
      ? buildMemoryContext(
          (await getMemoryDocument(db, { currentThreadId: chatThreadId, requireEnabled: true })).content,
          supportsTools,
        )
      : null
  const prompt = createPromptParts({
    modelName: model.name,
    operatorAppName: selectOperatorAppName(useConfigStore.getState().config),
    profile,
    memorySection,
    selectedMemoryToolNames,
    projectSection: buildProjectPromptSection(projectContext?.prompt ?? null, {
      // Only advertise the tool when it was actually registered above.
      hasSearchableChats,
    }),
    // Same rule: only describe the app when `get_app_context` actually exists,
    // and only advertise the actions that survived the merge above.
    miniAppSection: supportsTools
      ? [
          // Gated on the surface: with an artifact selected, `get_app_context`
          // reports the artifact, so claiming the app is on screen would point
          // the model at a tool that answers about something else.
          buildMiniAppPromptSection(miniApp, surface),
          buildMiniAppToolsPromptSection(
            miniAppSnapshot.tools.filter((tool) => registeredMiniAppTools.has(toToolsetName(tool))),
          ),
        ]
          .filter((section) => section !== null)
          .join('\n\n') || null
      : null,
    preferredName: settings.preferredName,
    location: {
      name: settings.locationName,
      lat: settings.locationLat ? parseFloat(settings.locationLat) : undefined,
      lng: settings.locationLng ? parseFloat(settings.locationLng) : undefined,
    },
    localization: {
      distanceUnit: settings.distanceUnit,
      temperatureUnit: settings.temperatureUnit,
      timeFormat: settings.timeFormat,
      currency: settings.currency,
    },
    integrationStatus: integrationStatuses.length > 0 ? integrationStatuses.join(', ') : 'READY',
    availableToolNames: Object.keys(merged.toolset),
    mcpServersSummary: merged.summary,
    skills: selectPromptSkillDefinitions(storedSkills, supportsTools, loadsSkillsByTool),
    supportsTools: loadsSkillsByTool,
    // The resolved locale rather than a `language` settings read: it is synchronous, so
    // it cannot lag behind the watched-query hydration, and it already folds in browser
    // negotiation the same way `X-App-Language` does.
    appLanguage: getActiveLocale(),
  })

  return {
    model,
    profile,
    supportsTools,
    sourceCollector,
    toolset: merged.toolset,
    skills,
    mcpToolsMetadata: merged.mcpTools,
    connectionToolNames: merged.connectionToolNames,
    stableSystemPrompt: prompt.stablePrompt,
    // The note rides the volatile prompt rather than a separate field so every
    // engine that composes stable + volatile (this file and the ACP harness)
    // carries it without knowing it exists.
    volatileSystemPrompt: miniAppContextNote
      ? `${prompt.volatilePrompt}\n\n${miniAppContextNote}`
      : prompt.volatilePrompt,
    embeddedSurface: surface,
  }
}

/** Order per-send system notes for the trailing half of the system prompt, with date/time first. */
export const buildVolatileSystemNotes = ({
  volatileSystemPrompt,
  skillSystemMessages,
  perSendNotes,
}: {
  volatileSystemPrompt: string
  skillSystemMessages: readonly string[]
  /** The notes shared with the agent harness, from `loadPerSendNotes`. */
  perSendNotes: readonly string[]
}): string[] => [volatileSystemPrompt, ...skillSystemMessages, ...perSendNotes]

/** Record one legacy empty-response retry in telemetry and transcript vocabularies. */
export const recordLegacyEmptyResponseRetry = (
  telemetry: Pick<TurnTelemetry, 'recordRetry'> | undefined,
  debugTranscript: { threadId: string; traceId: string } | undefined,
  attemptNumber: number,
): void => {
  telemetry?.recordRetry({
    layer: 'empty_response',
    reason: 'empty_response',
    attempt: attemptNumber + 1,
  })
  if (debugTranscript) {
    recordDebugTranscriptRetry(
      debugTranscript.threadId,
      debugTranscript.traceId,
      emptyResponseRetryReason,
      attemptsMadeFromCompletedRetries(attemptNumber - 1),
    )
  }
}

/**
 * Stream one response through the legacy built-in pipeline.
 *
 * Adapter callers supply the active turn consumer; direct callers receive a
 * local budget. Only empty-response attempts after the first consume here
 * because the routing fetch already consumed the initial request.
 */
export const aiFetchStreamingResponse = async ({
  reasoningEffort,
  init,
  modelId,
  mcpClients,
  reconnectClient,
  httpClient,
  getProxyFetch,
  turnBudget,
  webToolBudget,
  telemetry,
  debugTranscript,
}: AiFetchStreamingResponseOptions) => {
  const options = init as RequestInit & { body: string }
  const body = JSON.parse(options.body) as { messages: ThunderboltUIMessage[]; id: string }
  const abortSignal: AbortSignal | undefined = options.signal ?? undefined
  const { messages } = body
  const requestBudget = turnBudget ?? createTurnBudget().consumer

  // The chat instance saves the user message via `saveMessages` before
  // invoking the adapter — see `src/chats/chat-instance.ts`. By the time we
  // reach this function the user turn is already persisted.

  const db = getDb()
  const {
    model,
    profile,
    supportsTools,
    sourceCollector,
    toolset,
    skills,
    mcpToolsMetadata,
    connectionToolNames,
    stableSystemPrompt,
    volatileSystemPrompt,
    embeddedSurface,
  } = await prepareAiRequestConfig({
    modelId,
    mcpClients,
    reconnectClient,
    httpClient,
    webToolBudget,
    // The chat id rides the request body (see the destructure above), which is
    // how this path knows which thread — and so which project — it is serving.
    chatThreadId: body.id,
    telemetry,
  })
  if (!supportsTools) {
    console.log('Model does not support tools, skipping tool setup')
  }

  const activeNudges = getNudgeMessagesFromProfile(profile)
  const toolNames = Object.keys(toolset)
  const historyLoadedTools = loadedToolNamesFromHistory(messages, connectionToolNames)

  try {
    const baseModel = await createModel(model, getProxyFetch, telemetry)

    const wrappedModel = wrapLanguageModel({
      providerId: model.provider,
      model: baseModel,
      middleware: [
        extractReasoningMiddleware({
          tagName: 'think',
          startWithReasoning: Boolean(model.startWithReasoning),
        }),
      ],
    })

    const modelTemperature = profile?.temperature ?? inferenceDefaults.temperature
    const maxSteps = profile?.maxSteps ?? inferenceDefaults.maxSteps
    const maxAttempts = profile?.maxAttempts ?? inferenceDefaults.maxAttempts
    const nudgeThreshold = profile?.nudgeThreshold ?? inferenceDefaults.nudgeThreshold

    // Build provider options from profile + per-model DB settings
    // Uses vendor (actual model maker like 'mistral') for provider options key since the
    // backend recognizes vendor-specific options. Falls back to provider for user-created models.
    // See: https://github.com/vllm-project/vllm/issues/9019
    const providerOptionsKey = model.vendor ?? model.provider
    const rawOptions = {
      ...(model.supportsParallelToolCalls === 0 && { parallelToolCalls: false }),
      // OpenAI vendor models require systemMessageMode: 'developer' for Chat Completions API.
      // This is a transport-level requirement (not model tuning), so it's hardcoded as a baseline
      // rather than relying solely on the profile — custom OpenAI models may not have a profile.
      ...(model.vendor === 'openai' && { systemMessageMode: 'developer' as const }),
      ...profile?.providerOptions,
    }
    const effortProvider = model.provider === 'thunderbolt' ? (model.vendor ?? model.provider) : model.provider
    const toggleThinking =
      reasoningEffort !== undefined &&
      effortProvider === 'anthropic' &&
      (await loadReasoningCapabilities(model)).kind === 'toggle'
    const providerOptions = {
      [reasoningEffort === undefined ? providerOptionsKey : effortProvider]: reasoningProviderOptions(
        rawOptions,
        effortProvider,
        reasoningEffort,
        toggleThinking,
      ),
    }

    /**
     * Run a single streamText attempt and return the result along with metadata.
     * `loadedTools` are the connection tools loaded before this attempt started.
     */
    const runStreamText = (input: BuiltInModelInput, loadedTools: readonly string[]) => {
      return streamText({
        // SDK-internal retries are invisible to the shared per-turn request budget.
        // Keep retries in the app layers where every request is counted.
        maxRetries: 0,
        temperature: modelTemperature,
        model: wrappedModel,
        system: input.system,
        messages: input.messages,
        tools: supportsTools ? (toolset as ToolSet) : undefined,
        stopWhen: stepCountIs(maxSteps),
        providerOptions,

        // Re-pace the model's text/reasoning deltas to a steady word-by-word
        // cadence (claude.ai-style fluid streaming) instead of surfacing whole
        // provider/network chunks as large jumps. smoothStream only affects
        // delivery timing — tool calls, step boundaries, and onFinish are
        // untouched — and drains any buffered text fully before the stream ends.
        // `detectStreamChunk` keeps latin word-by-word but bounds space-free runs
        // (CJK, URLs, minified JSON) so they stream instead of buffering to the end.
        experimental_transform: smoothStream({ chunking: detectStreamChunk, delayInMs: smoothStreamWordDelayMs }),

        prepareStep: ({ steps, stepNumber, messages: stepMessages }) => {
          if (isFinalStep(steps.length, maxSteps)) {
            console.info(`Final step ${stepNumber} - telling model to wrap it up...`)
          }
          return buildStepOverrides({
            steps,
            activeTools: selectStepActiveToolNames(toolNames, connectionToolNames, loadedTools, steps),
            messages: stepMessages,
            currentSystemPrompt: input.system,
            profile,
            maxSteps,
            nudgeThreshold,
            activeNudges,
            webBudgetProbe: webToolBudget?.probe,
          })
        },

        abortSignal,
        onStepFinish: () => {
          telemetry?.recordStep()
        },
        onError: ({ error }) => {
          console.error('streamText error', { kind: classifyErrorKind(error) ?? 'unknown' })
        },

        // Handle malformed tool calls from models with weaker tool-calling capabilities
        experimental_repairToolCall: async ({ error }) => {
          if (NoSuchToolError.isInstance(error)) {
            telemetry?.recordToolCallValidationFailure('no_such_tool')
            console.warn('Tool call references unknown tool, skipping')
            return null
          }
          if (InvalidToolInputError.isInstance(error)) {
            telemetry?.recordToolCallValidationFailure('invalid_tool_input')
            console.warn('Tool call has invalid input, skipping')
            return null
          }
          telemetry?.recordToolCallValidationFailure('other')
          console.warn('Tool call failed validation, skipping')
          return null
        },
      })
    }

    // Use createUIMessageStream to handle retries
    // Following the official SDK pattern for multi-step streams:
    // - First stream: sendFinish: false (in case we need to continue)
    // - Continuation stream: sendStart: false (continues same message)
    // Skills v1 §4: resolve slash tokens in the most recent user message
    // into ephemeral system messages. Re-resolution happens on every send /
    // regenerate so the model sees the user's *current* skill library, not
    // a snapshot from when the message was originally typed.
    //
    // The composer (`chat-prompt-input.tsx`) uses the same helpers to size
    // the context-overflow estimate so the budget and the actual injection
    // stay in lockstep.
    const lastUserText = extractLastUserText(messages)
    const skillSystemMessages = await loadSkillTokenInstructions(lastUserText, skills)
    // An Office manual can take a network round trip to load; a send stopped meanwhile must not reach the provider.
    abortSignal?.throwIfAborted()

    // Preserve the upstream status (and detail) when surfacing an API error to
    // the client. The SDK otherwise flattens an APICallError to a bare "Bad
    // Request", hiding the status code the retry and attachment-remediation
    // layers need to classify it. Serialized as JSON so the client can parse it
    // back out (see `getErrorStatusCode`). Applied to every stream that can
    // surface the error — both `toUIMessageStream` calls and the outer stream.
    // The AI SDK callback supplies unknown; this exact alias keeps its contract because anti-slop rejects an explicit unknown parameter.
    type StreamError = Parameters<NonNullable<Parameters<typeof createUIMessageStream>[0]['onError']>>[0]
    const serializeStreamError = (error: StreamError): string => {
      if (APICallError.isInstance(error)) {
        return JSON.stringify({
          error: error.responseBody ?? error.message,
          status: error.statusCode,
          isRetryable: error.isRetryable,
          kind: classifyErrorKind(error),
        })
      }
      // A provider that can't serialize a part throws this client-side, before
      // any HTTP call — so there's no status to read. It's only a *content*
      // rejection (and only then worth attachment remediation) when the
      // unsupported functionality is a file part / media type; other unsupported
      // features (tools, structured output, reasoning) are just non-retryable and
      // must NOT be tagged 422, or they'd masquerade as a fixable attachment.
      if (UnsupportedFunctionalityError.isInstance(error)) {
        const isFilePart = /file part|media type/i.test(`${error.functionality} ${error.message}`)
        return JSON.stringify({
          error: error.message,
          status: isFilePart ? 422 : undefined,
          isRetryable: false,
          kind: classifyErrorKind(error),
        })
      }
      const message = error instanceof Error ? error.message : String(error)
      const kind = classifyErrorKind(error)
      return kind ? JSON.stringify({ error: message, kind }) : message
    }

    // The notes shared with the agent harness: the voice self-context while
    // voice is active, and the state of every ask in the thread. Only messages
    // that render an ask pay for the cache read.
    const perSendNotes = await loadPerSendNotes(
      messages,
      async (messageId) => (await getMessageCache(db, messageId))?.cache,
    )
    const volatileSystemNotes = buildVolatileSystemNotes({
      volatileSystemPrompt,
      skillSystemMessages,
      perSendNotes,
    })

    const stream = createUIMessageStream({
      generateId: uuidv7,
      onError: serializeStreamError,
      execute: async ({ writer }) => {
        // Hydrate reference-only PDF attachments into AI SDK file parts (bytes
        // read from IndexedDB) so the model receives them. Only the reference is
        // persisted/synced; the bytes are inlined here, in-flight to the model.
        // Quote parts are likewise flattened to Markdown blockquote text parts.
        // With a Mini App on screen, prior-turn `get_app_context` results are
        // superseded by the view in the system prompt — two descriptions of the
        // screen in one request is an invitation to pick the stale one.
        telemetry?.startPhase('attachment_hydration')
        const historyMessages = embeddedSurface === 'mini-app' ? supersedeAppContextResults(messages) : messages
        const baseMessages = await convertToModelMessages(
          hydrateQuotesAsText(await hydrateAttachmentsAsFileParts(historyMessages)),
        )
        telemetry?.endPhase('attachment_hydration')
        let currentInput = assembleBuiltInModelInput(stableSystemPrompt, baseMessages, volatileSystemNotes)
        if (debugTranscript) {
          recordDebugTranscriptSystemPrompts(debugTranscript.threadId, debugTranscript.traceId, [currentInput.system])
        }
        let attemptNumber = 1
        let isRetry = false
        // Track tool calls across ALL attempts — a retry may produce no tool calls
        // but the data from attempt 1's tools is still there to synthesize
        let anyAttemptHadToolCalls = false
        // A retry starts with no steps, so tools loaded by earlier attempts carry over here.
        let loadedTools = historyLoadedTools

        while (attemptNumber <= maxAttempts) {
          if (attemptNumber > 1 && !requestBudget.tryConsumeRequest()) {
            // Mirror the routing choke point's denial so both layers surface the
            // same named error instead of ending the turn as a silent finish.
            telemetry?.recordRetry({ layer: 'turn_budget', reason: 'request_budget_exhausted', attempt: attemptNumber })
            throw createTurnBudgetExhaustedError()
          }

          const result = runStreamText(currentInput, loadedTools)
          const messageMetadata = createMessageMetadata(
            modelId,
            sourceCollector,
            mcpToolsMetadata,
            embeddedSurface ?? undefined,
          )

          // If this is not the last possible attempt, we need to check for empty response
          if (attemptNumber < maxAttempts) {
            // Merge the stream without finish event (in case we need to retry)
            writer.merge(
              result.toUIMessageStream<ThunderboltUIMessage>({
                sendReasoning: true,
                messageMetadata,
                sendFinish: false,
                onError: serializeStreamError,
              }),
            )

            // Wait for the stream to complete to check the result
            const response = await result.response
            const totalText = extractTextFromMessages(response.messages)
            const hadToolCalls = hasToolCalls(response.messages)
            anyAttemptHadToolCalls = anyAttemptHadToolCalls || hadToolCalls

            // If we got a non-empty response, we're done - send finish event
            if (totalText.trim().length > 0) {
              writer.write({ type: 'finish' })
              return
            }

            // Empty response detected - retry if any attempt gathered tool data
            if (shouldRetry(totalText, anyAttemptHadToolCalls, attemptNumber, maxAttempts)) {
              // Escalate urgency on later retries
              const retryNudge =
                attemptNumber >= maxAttempts - 1
                  ? `${activeNudges.retry} This is your final retry — you must produce a non-empty response.`
                  : activeNudges.retry

              console.info(`Empty response detected, retrying (attempt ${attemptNumber + 1}/${maxAttempts})...`)
              recordLegacyEmptyResponseRetry(telemetry, debugTranscript, attemptNumber)
              currentInput = {
                ...currentInput,
                messages: [
                  ...currentInput.messages,
                  ...response.messages,
                  { role: 'user' as const, content: retryNudge },
                ],
              }

              loadedTools = [...loadedTools, ...loadedToolNamesFromSteps(await result.steps, connectionToolNames)]
              isRetry = true
              attemptNumber++
              continue
            }

            // Empty response with no tool calls across any attempt - send finish event and return
            writer.write({ type: 'finish' })
            return
          }

          // Last attempt - continue same message if retry, otherwise normal
          writer.merge(
            result.toUIMessageStream<ThunderboltUIMessage>({
              sendReasoning: true,
              messageMetadata,
              ...(isRetry && { sendStart: false }),
              onError: serializeStreamError,
            }),
          )
          return
        }
      },
    })

    return createUIMessageStreamResponse({ stream })
  } catch (error) {
    // A stopped send is not a failure, so the caller gets its abort back rather than an error response.
    if (abortSignal?.aborted) {
      throw error
    }
    console.error('aiFetchStreamingResponse error', error)
    const status =
      (error as { status?: number }).status ?? (error as { response?: { status?: number } }).response?.status
    return createChatErrorResponse((error as Error).message, status, classifyErrorKind(error))
  }
}
