/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Assembles a Pi {@link AgentHarness} for the APP — the in-browser analogue of
 * the CLI's `buildHarness`. Where the CLI binds a `NodeExecutionEnv` (real bash +
 * `node:fs`) and lets Pi's anthropic provider read `ANTHROPIC_API_KEY`, the app
 * harness runs in the app webview with an injected execution environment:
 *
 *   - the model is Pi's anthropic model wired through the caller's injected
 *     `fetch` (the app's CORS proxy) via {@link buildAnthropicModel};
 *   - by default, {@link BrowserExecutionEnv} uses an OPFS-backed ZenFS mount
 *     ({@link mountAgentFs}), with an in-memory fallback; desktop callers can
 *     instead supply a native environment;
 *   - the four coding tools (bash/read/write/edit) share that environment
 *     via {@link createCodingTools} — plain Pi `AgentTool`s, with no
 *     `@earendil-works/pi-coding-agent` (and
 *     hence no Node child-process/`undici`/TUI) cascade on the app path.
 *
 * Extra `tools` (e.g. the app's MCP tools converted via `./mcp-tools.ts`) are
 * appended and made active alongside the coding tools.
 */

import {
  AgentHarness,
  InMemorySessionRepo,
  type AgentHarnessOptions,
  type AgentTool,
  type FileError,
  type ThinkingLevel,
} from '@earendil-works/pi-agent-core'
import { buildAnthropicModel, type AgentFetch, type BuildAnthropicModelOptions } from './anthropic-model.ts'
import { buildConfidentialModel } from './confidential-model.ts'
import { buildOpenAiCompatModel } from './openai-compat-model.ts'
import { BrowserExecutionEnv } from './browser-env/browser-execution-env.ts'
import type { ReasoningEffort } from '../reasoning-effort.ts'
import { mountAgentFs } from './browser-env/mount.ts'
import { createCodingTools } from './coding-tools/index.ts'
import type { CodingEnvironment } from './execution-environment.ts'
import { ensureBufferPolyfill } from './ensure-buffer.ts'
import { buildSeedMessages, type SeedTurn } from './seed-history.ts'
import { installOutputLimitRecovery } from './output-limit.ts'
import {
  createHarnessCompaction,
  restoreCompaction,
  type CompactionCheckpoint,
  type HarnessCompaction,
} from './compaction.ts'

export type AppHarness = AgentHarness & {
  compaction: HarnessCompaction
  setReasoningEffort: (effort: ReasoningEffort | undefined, defaultLevel: ThinkingLevel) => Promise<void>
}

/** Mount-relative root under which every thread carves its isolated workspace. */
const workspaceRoot = '/workspace'

/**
 * Absolute mount-relative workspace directory for a thread. Each thread gets its
 * own subtree under {@link workspaceRoot} so concurrent threads never see each
 * other's files even though they share the one process-global ZenFS mount.
 *
 * @param threadId - the chat thread id (an app-generated id, e.g. a UUID)
 * @returns the thread's absolute workspace directory, e.g. `/workspace/<threadId>`
 */
export const workspaceDirFor = (threadId: string): string => {
  // The workspace dir is also the jail boundary for every coding tool, so a
  // threadId containing `/` or `..` would move the boundary and defeat the jail.
  // App thread ids are UUID-shaped; reject anything else loudly rather than
  // silently weakening isolation.
  if (!/^[A-Za-z0-9._-]+$/.test(threadId) || threadId === '.' || threadId === '..') {
    throw new Error(`unsafe threadId for workspace: ${threadId}`)
  }
  return `${workspaceRoot}/${threadId}`
}

/**
 * The model the harness runs, tagged by Pi engine family. All variants route
 * their LLM HTTP through an injected `fetch` (the app's proxy / SSO fetch):
 *
 *   - `anthropic` resolves a model from Pi's built-in catalog and wires the
 *     `@anthropic-ai/sdk` client through `fetch` ({@link buildAnthropicModel}).
 *   - `openai-compat` synthesizes a completions or Responses model for the app's
 *     OpenAI-wire providers (`openai`/`custom`/`openrouter`/`thunderbolt`/`otari`) and
 *     injects `fetch` around client construction ({@link buildOpenAiCompatModel}).
 *   - `confidential` adds catalog compatibility and attestation normalization
 *     around an OpenAI-compatible model ({@link buildConfidentialModel}).
 */
export type PiModelDescriptor =
  | {
      readonly kind: 'anthropic'
      /** Model id sent on the wire. */
      readonly modelId: string
      readonly catalogModelId?: string
      readonly thinkingLevelMap?: BuildAnthropicModelOptions['thinkingLevelMap']
      /** Optional Messages API base URL for a managed Anthropic proxy. */
      readonly baseURL?: string
      readonly contextWindow?: number
      /** Anthropic API key (HTTP still flows through `fetch`). */
      readonly apiKey: string
      /** Fetch every request is routed through — the app's proxy fetch. */
      readonly fetch: AgentFetch
      /** Build the model without Pi's catalog, from these facts (an org model). */
      readonly synthetic?: { readonly supportsImages: boolean }
    }
  | {
      readonly kind: 'openai-compat'
      readonly api?: 'openai-completions' | 'openai-responses'
      /** App provider name, also used as the Pi provider id. */
      readonly providerId: string
      /** Upstream model id sent on the wire. */
      readonly modelId: string
      /** OpenAI-compatible base URL. */
      readonly baseURL: string
      /** Bearer key for the OpenAI SDK (placeholder when `fetch` supplies auth). */
      readonly apiKey: string
      /** Provider-specific app fetch (proxy fetch, or thunderbolt SSO fetch). */
      readonly fetch: AgentFetch
      /** Whether to request a reasoning effort (else Pi sends none). */
      readonly reasoning: boolean
      /** Optional upstream context window. */
      readonly contextWindow?: number
      /** Whether the model accepts image input; drives the synthetic descriptor's
       *  input modalities (text-only strips images before the wire). */
      readonly supportsImages: boolean
    }
  | {
      readonly kind: 'confidential'
      readonly providerId: string
      readonly modelId: string
      readonly vendor: string | null
      readonly baseURL: string
      readonly apiKey: string
      readonly fetch: AgentFetch
      readonly reasoning: boolean
      readonly contextWindow?: number
      readonly maxTokens?: number
      readonly supportsImages: boolean
    }

/** Inputs for {@link buildAppHarness}. */
export type BuildAppHarnessOptions = {
  /** The model to run, tagged by Pi engine family. */
  readonly model: PiModelDescriptor
  /** System prompt sent with each model request. */
  readonly systemPrompt: AgentHarnessOptions['systemPrompt']
  /** Reasoning depth for the harness. */
  readonly thinkingLevel: ThinkingLevel
  /** Chat thread this harness serves. Its tools are bound to the thread's
   *  isolated workspace ({@link workspaceDirFor}). */
  readonly threadId: string
  /** Extra tools to register and activate alongside the four coding tools. */
  readonly tools?: AgentTool[]
  /** Prior conversation turns to seed into the session before the first prompt,
   *  so the agent has multi-turn context. Omitted/empty starts a blank session. */
  readonly history?: readonly SeedTurn[]
  /** Host environment and working directory; omitted uses the per-thread OPFS sandbox. */
  readonly execution?: { env: CodingEnvironment; cwd: string }
  readonly compaction?: CompactionCheckpoint
}

/** Remove the isolated browser workspace owned by a thread. */
export const removeAgentWorkspace = async (threadId: string): Promise<void> => {
  await mountAgentFs()
  const workspaceDir = workspaceDirFor(threadId)
  const env = new BrowserExecutionEnv({ cwd: workspaceDir })
  await env.remove(workspaceDir, { recursive: true, force: true })
}

/** A file to place in a thread's workspace, at a workspace-relative path. */
export type WorkspaceFile = {
  readonly path: string
  readonly content: string
}

/** A workspace file that could not be written, and why. */
export type WorkspaceWriteFailure = {
  readonly path: string
  readonly error: FileError
}

/**
 * Write files into the selected execution environment or the thread's browser
 * workspace. Standalone sandbox inputs are refreshed; shared project inputs can
 * preserve existing agent edits with preserveExisting. Native hosts always
 * preserve existing user files through their restoreFile implementation. A file that fails to write is returned, not thrown,
 * so one bad file can't fail every turn.
 *
 * @param threadId - the thread whose workspace receives the files
 * @param files - workspace-relative paths and their text content
 * @returns the files that could not be written
 */
export const writeAgentWorkspaceFiles = async (
  threadId: string,
  files: readonly WorkspaceFile[],
  execution?: BuildAppHarnessOptions['execution'],
  options?: { preserveExisting?: boolean },
): Promise<WorkspaceWriteFailure[]> => {
  const { env }: { env: CodingEnvironment } = execution ?? (await createBrowserEnvironment(threadId))
  const encoder = new TextEncoder()
  const failures: WorkspaceWriteFailure[] = []
  for (const file of files) {
    const restore =
      options?.preserveExisting && env instanceof BrowserExecutionEnv
        ? env.importFile
        : (env.restoreFile ?? env.writeFile)
    const written = await restore.call(env, file.path, encoder.encode(file.content))
    if (!written.ok) {
      failures.push({ path: file.path, error: written.error })
    }
  }
  return failures
}

const browserWorkspaceEnv = async (threadId: string) => {
  await mountAgentFs()
  return new BrowserExecutionEnv({ cwd: workspaceDirFor(threadId) })
}

/** A workspace file read under a size limit. */
export type WorkspaceFileRead =
  | { readonly status: 'read'; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly status: 'too-large' }
  | { readonly status: 'missing' }

/**
 * Read a file from a thread's workspace. The path is workspace-relative, and one that leaves the workspace is
 * refused like a missing file.
 *
 * @param threadId - the thread whose workspace holds the file
 * @param path - the file's path, relative to the workspace
 * @param maxBytes - the largest file to read; a larger one is refused before any of it is read
 * @param environment - the environment the agent's files live in; the thread's browser workspace when omitted
 * @returns the file's bytes, `too-large`, or `missing` when it is not a readable file in the workspace
 */
export const readAgentWorkspaceFile = async (
  threadId: string,
  path: string,
  maxBytes: number,
  environment?: CodingEnvironment,
): Promise<WorkspaceFileRead> => {
  const env = environment ?? (await browserWorkspaceEnv(threadId))
  if (env instanceof BrowserExecutionEnv) {
    // Checked first: the in-memory fallback reads a folder as bytes instead of failing.
    const info = await env.fileInfo(path)
    if (!info.ok || info.value.kind !== 'file') {
      return { status: 'missing' }
    }
    if (info.value.size > maxBytes) {
      return { status: 'too-large' }
    }
  }
  const read = await env.readBinaryFile(path)
  if (!read.ok) {
    return { status: 'missing' }
  }
  // Checked again in case the file grew after `fileInfo`; the only check for a supplied environment, which offers
  // no size lookup.
  return read.value.byteLength > maxBytes
    ? { status: 'too-large' }
    : // `readBinaryFile` returns a fresh copy, which owns its own ArrayBuffer.
      { status: 'read', bytes: read.value as Uint8Array<ArrayBuffer> }
}

/** Read a publishable HTML file through the selected environment's path and access rules. */
export const readAgentWorkspaceHtml = async (
  workspaceId: string,
  path: string,
  execution?: BuildAppHarnessOptions['execution'],
  signal?: AbortSignal,
): Promise<string> => {
  signal?.throwIfAborted()
  if (!/\.html$/i.test(path)) {
    throw new Error('Only .html files can be published as pages')
  }
  const { env }: { env: CodingEnvironment } = execution ?? (await createBrowserEnvironment(workspaceId))
  const resolved = await env.absolutePath(path)
  if (!resolved.ok) {
    throw resolved.error
  }
  signal?.throwIfAborted()
  const result = await env.readBinaryFile(resolved.value, signal)
  if (!result.ok) {
    throw result.error
  }
  signal?.throwIfAborted()
  if (result.value.byteLength > 2 * 1024 * 1024) {
    throw new Error('HTML pages must be no larger than 2 MiB')
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(result.value)
}

/**
 * Build a ready-to-run app harness, binding coding tools to the supplied environment
 * or a default isolated ZenFS workspace. Resolves the proxied model (anthropic,
 * OpenAI-compatible, or confidential) and returns the constructed harness.
 * Sandbox workspaces are removed on thread disposal; native files belong to the user.
 *
 * @param options - model descriptor, prompt, thinking level, thread id, extra tools, history
 * @returns the constructed {@link AgentHarness}
 */
export const buildAppHarness = async (options: BuildAppHarnessOptions): Promise<AppHarness> => {
  ensureBufferPolyfill()
  const { env, cwd: workspaceDir } = options.execution ?? (await createBrowserEnvironment(options.threadId))
  const session = await new InMemorySessionRepo().create({})
  const effortState: { current: ReasoningEffort | undefined } = { current: undefined }
  const getReasoningEffort = () => effortState.current
  const { models, model } =
    options.model.kind === 'anthropic'
      ? buildAnthropicModel({
          apiKey: options.model.apiKey,
          baseURL: options.model.baseURL,
          catalogModelId: options.model.catalogModelId,
          contextWindow: options.model.contextWindow,
          fetch: options.model.fetch,
          modelId: options.model.modelId,
          thinkingLevelMap: options.model.thinkingLevelMap,
          synthetic: options.model.synthetic,
        })
      : options.model.kind === 'confidential'
        ? buildConfidentialModel({ ...options.model, getReasoningEffort })
        : buildOpenAiCompatModel({
            api: options.model.api,
            getReasoningEffort,
            providerId: options.model.providerId,
            modelId: options.model.modelId,
            baseURL: options.model.baseURL,
            apiKey: options.model.apiKey,
            fetch: options.model.fetch,
            reasoning: options.model.reasoning,
            contextWindow: options.model.contextWindow,
            supportsImages: options.model.supportsImages,
          })

  const tools: AgentTool[] = [...createCodingTools(env, { cwd: workspaceDir }), ...(options.tools ?? [])]

  const harness = new AgentHarness({
    session,
    models,
    model,
    tools,
    activeToolNames: tools.map((tool) => tool.name),
    thinkingLevel: options.thinkingLevel,
    systemPrompt: options.systemPrompt,
  })
  installOutputLimitRecovery(harness)

  // Seed prior turns into the (idle) session so the first prompt runs with full
  // conversational context. `appendMessage` writes straight to the session while
  // idle; `prompt` then reads them back via `session.buildContext()`.
  if (options.compaction) {
    await restoreCompaction(session, options.compaction)
  }
  for (const message of buildSeedMessages(options.history)) {
    await harness.appendMessage(message)
  }

  return Object.assign(harness, {
    setReasoningEffort: async (effort: ReasoningEffort | undefined, defaultLevel: ThinkingLevel) => {
      const level = effort === undefined ? defaultLevel : effort === 'none' ? 'off' : effort
      if (harness.getThinkingLevel() !== level) {
        await harness.setThinkingLevel(level)
      }
      effortState.current = effort
    },
    compaction: createHarnessCompaction(harness, session, options.compaction),
  })
}

/** Initialize only the sandbox path; native runs never mount or modify OPFS. */
const createBrowserEnvironment = async (threadId: string) => {
  await mountAgentFs()
  const cwd = workspaceDirFor(threadId)
  const env = new BrowserExecutionEnv({ cwd })
  const created = await env.createDir(cwd)
  if (!created.ok) {
    throw created.error
  }
  return { env, cwd }
}
