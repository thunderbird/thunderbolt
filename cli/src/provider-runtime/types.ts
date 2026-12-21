/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CompactionCheckpoint, CompactionEvent } from '../../../shared/agent-core/compaction.ts'
import type { ReasoningCapabilities, ReasoningEffort } from '../../../shared/reasoning-effort.ts'
import type { AgentHarness, AgentHarnessEvent, AgentMessage, ToolCallEvent, ToolCallResult } from '@earendil-works/pi-agent-core'
import type { Api, AssistantMessage, Model, MutableModels } from '@earendil-works/pi-ai'
import type { RequestInfo } from 'undici-types'
import type { ConfigModels } from '../../../shared/models.ts'
import type { BuiltinProvider } from '../agent/types.ts'
import type { LogoutResult } from '../auth/logout.ts'

export type AccountFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
export type ManagedCatalog = Readonly<ConfigModels>
export type ManagedCatalogLoader = (
  backendUrl: string,
  credential: ResolvedAccountCredential | null,
  fetchFn?: AccountFetch,
  timeoutMs?: number,
) => Promise<ManagedCatalog>
export type ProviderStatus = 'authenticated' | 'not authenticated' | 'authentication required'
export type DeviceGrantPresentation = {
  readonly showVerification: (value: {
    readonly verificationUrl: string
    readonly userCode: string
    readonly qrBlock?: string
  }) => void
  readonly showStatus: (status: 'waiting' | 'success' | 'error', message?: string) => void
  readonly promptToOpenBrowser?: (url: string) => Promise<void>
}
export type ProviderManagerItem = {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly wireModel?: string
  readonly confidential?: boolean
}
export type ProviderManagerIO = DeviceGrantPresentation & {
  readonly choose: (title: string, items: readonly ProviderManagerItem[]) => Promise<string | null>
  readonly readText: (prompt: string) => Promise<string | null>
  readonly readSecret: (prompt: string) => Promise<string | null>
  readonly write: (text: string) => void
}

export type FireworksModelApi = 'anthropic-messages' | 'openai-completions'

export type ByokProfile = {
  readonly id: string
  readonly label: string
  readonly defaultModel: string
  readonly apiKey: string | null
  readonly credentialStatus: 'authenticated' | 'not-authenticated' | 'authentication-required'
} & (
  | { readonly provider: Exclude<BuiltinProvider, 'fireworks'> }
  | { readonly provider: 'fireworks'; readonly modelApi?: FireworksModelApi }
  | {
      readonly provider: 'openai-compat'
      readonly baseUrl: string
      /**
       * Context window of `defaultModel` in tokens. The endpoint does not report
       * it, and compaction otherwise assumes the shared 128K default.
       */
      readonly contextWindow?: number
    }
)

export type CliConfig = {
  readonly version: 3
  readonly activeProviderId: 'thunderbolt' | string | null
  readonly thunderbolt: { readonly defaultModelId: string }
  readonly providers: readonly ByokProfile[]
}

export type CliAuth = {
  readonly version: 2
  readonly backendUrl: string
  readonly deviceId: `cli-${string}`
  readonly userCacheSecret: string
} & (
  | { readonly registration: 'legacy' | 'registered'; readonly bearer: string }
  | { readonly registration: 'authentication-required'; readonly bearer: null }
)

export type ResolvedAccountCredential =
  | {
      readonly type: 'session'
      readonly backendUrl: string
      readonly bearer: string
      readonly deviceId: `cli-${string}`
      readonly userCacheSecret: Uint8Array
    }
  | { readonly type: 'pat'; readonly backendUrl: string; readonly token: string }

export type SessionCredential = Extract<ResolvedAccountCredential, { readonly type: 'session' }>

export type InvocationSelection = {
  readonly providerId?: 'thunderbolt' | string
  readonly model?: string
  readonly apiKey?: string
  readonly baseUrl?: string
  /** Per-process context window for an OpenAI-compatible model, in tokens. */
  readonly contextWindow?: number
}
export type ProviderSwitchCommand =
  | { readonly type: 'use'; readonly providerId: 'thunderbolt' | string; readonly model?: string }
  | {
      readonly type: 'commit-staged-byok'
      readonly providerId: string
      readonly activate: boolean
    }
  | { readonly type: 'select-model'; readonly providerId: 'thunderbolt' | string; readonly model: string }

export type ProviderCommand =
  | ProviderSwitchCommand
  | { readonly type: 'commit-persistence'; readonly command: ProviderSwitchCommand }
  | { readonly type: 'remove-byok'; readonly providerId: string }
  | { readonly type: 'load-models'; readonly providerId: 'thunderbolt' | string }
  | { readonly type: 'login'; readonly presentation: DeviceGrantPresentation; readonly signal?: AbortSignal }
  | {
      readonly type: 'logout'
      readonly presentation: DeviceGrantPresentation
      readonly signal?: AbortSignal
      /** Receives the remote logout result, which the snapshot does not carry. */
      readonly onResult?: (result: LogoutResult) => void
    }
  | { readonly type: 'clear-active' }
  | { readonly type: 'rollback-persistence'; readonly revision: number }
  | { readonly type: 'finalize-persistence'; readonly revision: number }

export type ProviderSnapshot = {
  readonly revision: number
  readonly activeProviderId: 'thunderbolt' | string | null
  readonly thunderbolt: {
    readonly status: ProviderStatus
    readonly defaultModelId: string
    readonly models?: readonly ProviderManagerItem[]
  }
  readonly providers: readonly {
    readonly id: string
    readonly label: string
    readonly provider: string
    readonly status: ProviderStatus
    readonly defaultModel: string
    readonly models?: readonly ProviderManagerItem[]
    readonly modelApi?: FireworksModelApi
    readonly baseUrl?: string
    readonly contextWindow?: number
  }[]
}

export type ProviderRuntimeError = {
  readonly code:
    | 'config-invalid'
    | 'provider-not-found'
    | 'model-not-found'
    | 'authentication-required'
    | 'authentication-rejected'
    | 'device-disconnected'
    | 'WEB_LOGIN_REQUIRED'
    | 'network'
    | 'attestation-failed'
    | 'persistence-failed'
  readonly message: string
}

/** Creates an Error carrying a stable provider-runtime error code. */
export const providerRuntimeError = <Code extends ProviderRuntimeError['code']>(
  code: Code,
  message: string,
): Error & ProviderRuntimeError & { readonly code: Code } => Object.assign(new Error(message), { code, message })

/** Narrows an Error to the provider-runtime contract and optional exact code. */
export const isProviderRuntimeError = <Code extends ProviderRuntimeError['code']>(
  error: Error,
  code?: Code,
): error is Error & ProviderRuntimeError & { readonly code: Code } =>
  'code' in error && (code === undefined || error.code === code)

export type PreparedPiBinding = {
  readonly providerId: 'thunderbolt' | string
  readonly wireModel: string
  readonly persistsCredentialStatus: boolean
  readonly piModel: Model<Api>
  /** Provider discovery overrides Pi's static catalog; an empty list hides unverified controls. */
  readonly reasoningCapabilities?: ReasoningCapabilities
  readonly install: (models: MutableModels) => void
  readonly attach: (harness: AgentHarness) => () => void
  readonly dispose: () => Promise<void>
}

export const noopBindingLifecycle = {
  attach: () => () => {},
  dispose: async () => {},
} satisfies Pick<PreparedPiBinding, 'attach' | 'dispose'>

/** Whether `/compact` asked for a compaction or the context filled up mid-prompt. */
export type CompactionTrigger = 'manual' | 'automatic'

export type { CompactionEvent }

export type CompactionStatusListener = (event: CompactionEvent, trigger: CompactionTrigger) => void

/** Estimated tokens in the next request and the model's context window. */
export type ContextUsage = { readonly used: number; readonly size: number }

export type HarnessRuntime = {
  readonly reasoning: {
    readonly capabilities: () => ReasoningCapabilities
    readonly current: () => ReasoningEffort | undefined
    readonly set: (effort: ReasoningEffort) => Promise<void>
  }
  readonly subscribe: (listener: (event: AgentHarnessEvent) => void) => () => void
  readonly registerToolCallGate: (handler: (event: ToolCallEvent) => Promise<ToolCallResult | undefined>) => void
  readonly steer: (text: string) => Promise<void>
  readonly prompt: (text: string) => Promise<AssistantMessage>
  /** Summarize earlier history now; resolves `null` when `abort` cancels it. */
  readonly compact: (instructions?: string) => Promise<CompactionCheckpoint | null>
  /** Observe manual and automatic compaction, including the automatic runs inside a prompt. */
  readonly onCompactionStatus: (listener: CompactionStatusListener) => () => void
  /** Estimate how full the context is now, the same figure automatic compaction checks against. */
  readonly contextUsage: () => Promise<ContextUsage>
  /** The durable checkpoint of the latest compaction this runtime performed, or `undefined` if none. */
  readonly checkpoint: () => Promise<CompactionCheckpoint | undefined>
  /** Replace the session with `messages` (after the optional compaction `checkpoint`), for resuming a stored chat. */
  readonly loadHistory: (history: {
    readonly messages: readonly AgentMessage[]
    readonly checkpoint?: CompactionCheckpoint
  }) => Promise<void>
  readonly abort: () => Promise<void>
  readonly currentProviderId: () => string | null
  readonly switchBinding: (
    binding: PreparedPiBinding,
    transaction: HarnessBindingTransaction,
    options: { readonly forceReplace: boolean },
  ) => Promise<void>
  readonly deactivate: (
    persist: () => Promise<void>,
    options: { readonly onPersistFailure: 'restore-binding' | 'remain-deactivated' },
  ) => Promise<void>
  readonly dispose: () => Promise<void>
}

export type HarnessBindingTransaction = {
  readonly commit: () => Promise<void>
  readonly rollback: () => Promise<void>
  readonly finalize: () => Promise<void>
}

export type ProviderRuntime = {
  readonly snapshot: () => ProviderSnapshot
  readonly manage: (command: ProviderCommand) => Promise<ProviderSnapshot>
  readonly prepare: (
    selection: InvocationSelection,
    signal?: AbortSignal,
    advisorySignal?: AbortSignal,
  ) => Promise<PreparedPiBinding>
}

export type CommandOutcome =
  | {
      readonly kind: 'switch'
      readonly selection: InvocationSelection
      readonly persist: ProviderSwitchCommand
      readonly forceReplace: boolean
    }
  | {
      readonly kind: 'deactivate'
      readonly persist: ProviderCommand | null
      readonly failure?: Error & ProviderRuntimeError
    }
  | { readonly kind: 'handled' }
  | { readonly kind: 'forward'; readonly text: string }
  | { readonly kind: 'exit'; readonly deleteLocalData?: true }
export type ProviderManagerMode = 'providers' | 'models' | 'first-run' | 'login' | 'logout'
export type ProviderManagerRunner = (mode: ProviderManagerMode) => Promise<CommandOutcome>
export type AccountActions = {
  readonly login: (
    presentation: DeviceGrantPresentation,
    signal?: AbortSignal,
  ) => Promise<Extract<CliAuth, { readonly bearer: string }>>
  readonly logout: (presentation: DeviceGrantPresentation, signal?: AbortSignal) => Promise<LogoutResult>
}
