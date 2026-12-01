/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { LanguageModelV2Usage } from '@ai-sdk/provider'
import type { SourceMetadata } from './types/source'
import type { UIMessage, UITools } from 'ai'
import type { DrizzleQuery } from '@powersync/drizzle-driver'
import type { InferSelectModel } from 'drizzle-orm'
import type { PostHog } from 'posthog-js'
import type { z } from 'zod'
import type { ImageSupport, SharedModel } from '@shared/defaults/models'
import type { OrgCreatableProviderType } from '@shared/org-connections'
import type { CompactionCheckpoint } from '@shared/agent-core'
import type { AcpCompaction, AcpContextUsage } from '@/acp/compaction'
import type { DebugTranscriptMessageMetadataV1 } from './debug-transcript/types'
import type { EmbeddedSurfaceChoice } from './ai/embedded-surface'
import type { HttpClient } from './contexts'
import type { AnyDrizzleDatabase } from './db/database-interface'
import type {
  chatMessagesTable,
  chatThreadsTable,
  mcpServersTable,
  modelProfilesTable,
  modelsTable,
  projectsTable,
  promptsTable,
  settingsTable,
  skillsTable,
  tasksTable,
  triggersTable,
} from './db/tables'

export type InitData = {
  db: AnyDrizzleDatabase
  cloudUrl: string
  posthogClient: PostHog | null
  httpClient: HttpClient
  experimentalFeatureTasks: boolean
  experimentalFeatureVoice: boolean
  sidebarOpen: boolean
}

/**
 * Reference to a locally-stored chat attachment (e.g. a PDF). Carries NO bytes:
 * the blob lives on-device in IndexedDB (see `lib/file-blob-storage`) keyed by
 * `localFileId`; only this reference is persisted in the message and synced.
 */
export type AttachmentData = {
  localFileId: string
  filename: string
  mimeType: string
  /**
   * How this attachment should be delivered to the model. Defaults to native
   * (raw bytes as a file part). The remediation sets this when a model couldn't
   * read the native file: `'text'` runs the client-side transformer and sends
   * extracted text; `'images'` rasterizes the pages (scans) and sends them as
   * image parts. Hydration honors it. Persisted on the reference so it survives
   * `regenerate()` and reload.
   */
  deliverAs?: 'text' | 'images'
}

/**
 * A passage the user quoted from an earlier message to reply to (see the quote-
 * reply flow). Like {@link AttachmentData} it's a reference-only, UI-first part:
 * it renders as a chip in the composer and a blockquote in the sent bubble, and
 * is hydrated into a `> …` text part at send time so the model sees the context.
 */
export type QuoteData = {
  /** The verbatim selected text. */
  text: string
  /** The message the passage was quoted from — provenance for a future "jump to source". */
  sourceMessageId?: string
}

/**
 * Custom `data-*` parts on Thunderbolt messages (`data-attachment` →
 * {@link AttachmentData}, `data-quote` → {@link QuoteData}).
 */
export type ThunderboltUIDataTypes = {
  attachment: AttachmentData
  quote: QuoteData
  'acp-compaction': AcpCompaction
}

export type ThunderboltUIMessage = UIMessage<UIMessageMetadata, ThunderboltUIDataTypes, UITools>

export type SaveMessagesFunction = (params: {
  id: string
  messages: ThunderboltUIMessage[]
  /** Historical message edits must not replace the thread's current context size. */
  updateContext?: boolean
}) => Promise<void>

/**
 * Persists a single in-flight assistant message during streaming (crash-recovery
 * fast path). `parentId` is supplied by the caller so the DAL can skip the
 * per-save thread and last-message lookups. See
 * {@link import('@/dal').saveStreamingAssistantMessage}.
 */
export type SaveStreamingMessageFunction = (params: {
  threadId: string
  message: ThunderboltUIMessage
  parentId: string | null
}) => Promise<void>

/**
 * Helper type to make specific keys required (non-null).
 * Used to create application types from row types where certain fields
 * should be guaranteed to be present for non-deleted records.
 */
type WithRequired<T, K extends keyof T> = T & { [P in K]-?: NonNullable<T[P]> }

// Row types - Raw database row types matching the nullable schema
export type ChatMessageRow = InferSelectModel<typeof chatMessagesTable>
export type ChatThreadRow = InferSelectModel<typeof chatThreadsTable>
export type Setting = InferSelectModel<typeof settingsTable>
export type ModelRow = InferSelectModel<typeof modelsTable>
export type TaskRow = InferSelectModel<typeof tasksTable>
export type McpServerRow = InferSelectModel<typeof mcpServersTable>
export type PromptRow = InferSelectModel<typeof promptsTable>
export type SkillRow = InferSelectModel<typeof skillsTable>
export type TriggerRow = InferSelectModel<typeof triggersTable>
export type ModelProfileRow = InferSelectModel<typeof modelProfilesTable>
export type ProjectRow = InferSelectModel<typeof projectsTable>

// Application types - Row types with previously-required fields made non-null
export type ChatMessage = WithRequired<ChatMessageRow, 'content' | 'role' | 'chatThreadId'>
export type ChatThread = WithRequired<ChatThreadRow, 'isEncrypted' | 'wasTriggeredByAutomation'>
/** Credentials and OAuth references come from the device-only models_secrets join, never the synced row. */
export type Model = Omit<
  WithRequired<
    ModelRow,
    | 'provider'
    | 'name'
    | 'model'
    | 'enabled'
    | 'toolUsage'
    | 'isConfidential'
    | 'startWithReasoning'
    | 'supportsParallelToolCalls'
  >,
  'providerConnectionId'
> & {
  providerConnectionId?: string | null
  connectionName?: string | null
  connectionReady?: boolean
  apiKey: string | null
  oauthProvider?: 'tinfoil' | null
  providerDefault?: number | null
  hasLocalCredentialRecord?: boolean
  /** Image support its owner declared: an org admin, for an org model. Device rows carry none. */
  imageSupport?: ImageSupport | null
  /**
   * An org model's connection type, which names and draws its provider; null when this device doesn't
   * know it yet. Undefined on every device model.
   */
  orgProvider?: OrgCreatableProviderType | null
}

/**
 * Compile-time invariant: every shipped `SharedModel` default (see
 * `shared/defaults/models.ts`) must be structurally assignable to `Model` with
 * the DAL-joined `apiKey` and user-owned `reasoningEffort` stripped. If `Model` gains a required field that
 * `SharedModel` doesn't cover, the assignment below errors, forcing us to
 * update the shared type in the same change. Never called at runtime; exported
 * so `noUnusedLocals` doesn't strip the guard.
 */
export const _sharedModelIsSubsetOfModel = (model: SharedModel): Omit<Model, 'apiKey' | 'reasoningEffort'> => model
export type Task = WithRequired<TaskRow, 'item' | 'order' | 'isComplete'>
export type McpServer = WithRequired<McpServerRow, 'name' | 'type' | 'enabled'>
export type Prompt = WithRequired<PromptRow, 'prompt' | 'modelId'>
/** Skills are user-authored slash commands. `enabled` defaults to 1; `pinnedOrder` is NULL when unpinned. */
export type Skill = WithRequired<SkillRow, 'name' | 'description' | 'instruction' | 'enabled'>
export type Trigger = WithRequired<TriggerRow, 'triggerType' | 'isEnabled' | 'promptId'>
export type ModelProfile = WithRequired<ModelProfileRow, 'modelId'>
export type Project = WithRequired<ProjectRow, 'name'>

/**
 * Query usable with PowerSync's toCompilableQuery and direct await.
 * When awaited, resolves to T[] without manual cast.
 */
export type DrizzleQueryWithPromise<T> = DrizzleQuery<T> & PromiseLike<T[]>

export type AutomationRun = {
  prompt: Prompt | null
  wasTriggeredByAutomation: boolean
  isAutomationDeleted: boolean
}

export type UIMessageMetadata = {
  /** Pi context checkpoint; the visible transcript remains intact. */
  contextCompaction?: CompactionCheckpoint
  /** Current model context, separate from billable generation usage. */
  contextTokens?: number
  acpContextUsage?: AcpContextUsage
  /** An explicit agent command, sent verbatim without prompt decoration. */
  acpCommand?: 'compact'
  /** An ask widget's answers, sent as a user turn the transcript does not show (the card is the visible record). */
  askAnswers?: true
  modelId?: string
  /** Correlates a persisted turn with its richer session-scoped debug capture. */
  debugTranscript?: DebugTranscriptMessageMetadataV1
  usage?: LanguageModelV2Usage
  oauthRetry?: boolean
  reasoningTime?: Record<string, number>
  reasoningStartTimes?: Record<string, number>
  sources?: SourceMetadata[]
  /** Inline citation markers emitted by the Haystack pipeline. */
  haystackReferences?: HaystackReferenceMeta[]
  /** Source documents surfaced by the Haystack pipeline. */
  haystackDocuments?: HaystackDocumentMeta[]
  /**
   * Maps each MCP tool actually invoked in this message — keyed by its exact
   * namespaced name (`<prefix>_<tool>`, e.g. `render_list_services`) — to the
   * owning server's display `name`/`url` plus the bare `toolName` (so the de-
   * namespaced label can be rendered). Built by `mergeMcpTools` (which knows the
   * exact name→server ownership) and scoped to invoked tools by
   * `createMessageMetadata`, so it's absent on messages with no MCP tool calls.
   *
   * Exact keys make display attribution unambiguous — no prefix heuristics.
   * Messages produced before this field existed (including preview-env messages
   * persisted with the earlier prefix-keyed `mcpServers` shape) simply lack
   * `mcpTools`, so they render via the graceful fallback (prettified full tool
   * name + generic icon + no server badge).
   */
  mcpTools?: Record<string, { name: string; url: string; toolName: string }>
  /**
   * Which embedded surface this turn's `get_app_context` read. A Mini App and an
   * artifact answer under that one tool name, so this is how a later send can
   * supersede a stale Mini App screen read without erasing an artifact read.
   * Set only on turns that called the tool. Older messages lack it and are left
   * alone, since they may well be artifact reads.
   */
  embeddedSurface?: Exclude<EmbeddedSurfaceChoice, null>
  /**
   * Set on a prompt when the user stopped its reply. If the reply had no text
   * yet, later turns show the model a stop marker after the prompt, so the
   * model doesn't answer it again.
   */
  stoppedByUser?: boolean
}

/**
 * Inline citation reference emitted by the Haystack pipeline.
 * Each entry corresponds to a [N] marker in the message text.
 */
export type HaystackReferenceMeta = {
  /** 1-based position of the [N] marker in the text. */
  position: number
  /** Deepset file UUID. */
  fileId: string
  /** Display name of the file. */
  fileName: string
  /** Optional page number within the file. */
  pageNumber?: number
}

/**
 * Source document surfaced by the Haystack pipeline.
 */
export type HaystackDocumentMeta = {
  /** Deepset document UUID. */
  id: string
  /** Snippet text. */
  content: string
  /** Relevance score (0-1). */
  score: number
  /** File reference. */
  file: { id: string; name: string }
}

export type ToolConfig = {
  name: string
  description: string
  verb: string
  parameters: z.ZodObject<any, any>
  execute: (params: any) => Promise<any>
  /**
   * When true, identical calls within a single streaming response reuse the
   * first result instead of re-executing (see `createTool`). Set ONLY on
   * deterministic, read-only tools — never on side-effecting/write tools.
   */
  cacheable?: boolean
}

export type AuthProviderBackendConfig = {
  client_id: string
  configured: boolean
}

// Re-export types from schemas to maintain backward compatibility
