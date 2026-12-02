/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { WidgetCacheData } from '@/widgets'
import type { UIMessage } from 'ai'
import type { UIMessageMetadata } from '@/types'
import { customAgentTypes, systemAgentTypes } from '@shared/acp-types'
import { imageSupportValues } from '@shared/defaults/models'
import { orgAgentCategories, type OrgAgentCapabilities, orgAgentTypes } from '@shared/org-agents'
import { orgCreatableProviderTypes, orgMcpServerTypes } from '@shared/org-connections'
import { orgResourceOrigins } from '@shared/org-resources'
import { sql } from 'drizzle-orm'
import { index, integer, real, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const settingsTable = sqliteTable('settings', {
  // Column is named 'id' in DB for PowerSync compatibility, but accessed as 'key' in TypeScript
  key: text('id').primaryKey(),
  value: text('value'),
  updatedAt: text('updated_at').default(sql`(datetime('now'))`),
  defaultHash: text('default_hash'),
  userId: text('user_id'),
})

export const chatThreadsTable = sqliteTable(
  'chat_threads',
  {
    id: text('id').primaryKey(),
    title: text('title'),
    isEncrypted: integer('is_encrypted').default(0),
    triggeredBy: text('triggered_by'),
    wasTriggeredByAutomation: integer('was_triggered_by_automation').default(0),
    contextSize: integer('context_size'),
    acpSessionId: text('acp_session_id'),
    agentId: text('agent_id'),
    /** Owning project, or null for a loose chat. Deleting a project orphans its
     *  chats (sets this back to null) rather than deleting them. */
    projectId: text('project_id'),
    /** Mini App this chat was started from, or null. Deregistering an app leaves
     *  its chats intact — the registry is deployment config, so an app can
     *  disappear between releases and the chat has to outlive it. */
    miniAppId: text('mini_app_id'),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_chat_threads_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_chat_threads_project')
      .on(table.projectId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('idx_chat_threads_mini_app')
      .on(table.miniAppId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

/**
 * A Projects workspace: durable instructions applied to every chat in the
 * project, with membership carried by `chat_threads.project_id`.
 */
export const projectsTable = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    description: text('description'),
    /** Always-on instructions injected into every chat in this project. */
    instructions: text('instructions'),
    icon: text('icon'),
    pinnedOrder: integer('pinned_order'),
    createdAt: text('created_at').default(sql`(datetime('now'))`),
    updatedAt: text('updated_at').default(sql`(datetime('now'))`),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_projects_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const chatMessagesTable = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    content: text('content'),
    role: text('role').$type<UIMessage['role']>(),
    parts: text('parts', { mode: 'json' }).$type<UIMessage['parts']>(),
    chatThreadId: text('chat_thread_id'),
    modelId: text('model_id'),
    parentId: text('parent_id'),
    cache: text('cache', { mode: 'json' }).$type<Record<string, WidgetCacheData>>(),
    metadata: text('metadata', { mode: 'json' }).$type<UIMessageMetadata>(),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_chat_messages_active')
      .on(table.chatThreadId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const tasksTable = sqliteTable(
  'tasks',
  {
    id: text('id').primaryKey(),
    item: text('item'),
    order: integer('order').default(0),
    isComplete: integer('is_complete').default(0),
    defaultHash: text('default_hash'),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_tasks_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const modelsTable = sqliteTable(
  'models',
  {
    id: text('id').primaryKey(),
    providerConnectionId: text('provider_connection_id'),
    provider: text('provider', {
      enum: ['openai', 'custom', 'openrouter', 'thunderbolt', 'anthropic', 'tinfoil', 'otari'],
    }),
    name: text('name'),
    model: text('model'),
    url: text('url'),
    isSystem: integer('is_system').default(0),
    enabled: integer('enabled').default(1),
    toolUsage: integer('tool_usage').default(1),
    isConfidential: integer('is_confidential').default(0),
    startWithReasoning: integer('start_with_reasoning').default(0),
    reasoningEffort: text('reasoning_effort'),
    supportsParallelToolCalls: integer('supports_parallel_tool_calls').default(1),
    contextWindow: integer('context_window'),
    deletedAt: text('deleted_at'),
    defaultHash: text('default_hash'),
    vendor: text('vendor'),
    description: text('description'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_models_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

/** Local-only table for model API keys and OAuth connection references. Never synced via PowerSync. */
export const modelsSecretsTable = sqliteTable('models_secrets', {
  modelId: text('id').primaryKey(),
  apiKey: text('api_key'),
  /** The model's provider and URL when the key was saved. The key is read only while the
   *  model still has them, so a changed endpoint (edit, sync or import) never receives it. */
  provider: text('provider'),
  url: text('url'),
  oauthProvider: text('oauth_provider', { enum: ['tinfoil'] }),
  providerDefault: integer('provider_default'),
})

/** Synced connection metadata. Authentication is always specific to this device. */
export const providerConnectionsTable = sqliteTable('provider_connections', {
  id: text('id').primaryKey(),
  provider: text('provider', {
    enum: ['openai', 'anthropic', 'custom', 'openrouter', 'tinfoil', 'otari', 'exa', 'brave', 'tavily'],
  }),
  name: text('name'),
  url: text('url'),
  authMethod: text('auth_method', { enum: ['oauth', 'api_key'] }),
  enabled: integer('enabled').default(1),
  createdAt: text('created_at'),
  updatedAt: text('updated_at'),
  deletedAt: text('deleted_at'),
  userId: text('user_id'),
})

/** The binding prevents synced endpoint changes from redirecting a device's credentials. */
export const providerConnectionSecretsTable = sqliteTable('provider_connection_secrets', {
  id: text('id').primaryKey(),
  credentials: text('credentials'),
  binding: text('binding'),
})

/** Local-only table for integration credentials (Google, Microsoft, Tinfoil OAuth tokens). Never synced via PowerSync. */
export const integrationsSecretsTable = sqliteTable('integrations_secrets', {
  provider: text('id').primaryKey(), // 'google' | 'microsoft' | 'tinfoil'
  credentials: text('credentials'), // JSON blob (OAuth tokens)
  enabled: integer('enabled').default(0),
})

/** Local-only table for MCP server credentials (bearer tokens / API keys). Never synced via PowerSync. */
export const mcpSecretsTable = sqliteTable('mcp_secrets', {
  id: text('id').primaryKey(), // = mcp_servers.id
  credentials: text('credentials'), // JSON blob (e.g. { type: 'bearer', token, approvedUrl })
})

export const mcpServersTable = sqliteTable(
  'mcp_servers',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    type: text('type', { enum: ['http', 'sse', 'stdio', 'iroh'] }).default('http'),
    url: text('url'),
    command: text('command'),
    args: text('args'),
    enabled: integer('enabled').default(1),
    createdAt: text('created_at').default(sql`(datetime('now'))`),
    updatedAt: text('updated_at').default(sql`(datetime('now'))`),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_mcp_servers_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const promptsTable = sqliteTable(
  'prompts',
  {
    id: text('id').primaryKey(),
    title: text('title'),
    prompt: text('prompt'),
    modelId: text('model_id'),
    deletedAt: text('deleted_at'),
    defaultHash: text('default_hash'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_prompts_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const skillsTable = sqliteTable(
  'skills',
  {
    id: text('id').primaryKey(),
    /** Slash-token slug (`/code-review`) — lowercase, hyphenated, unique per user. */
    name: text('name'),
    /** Human display name ("Code Review"). Older rows may be null — display falls back to `name`. */
    label: text('label'),
    description: text('description'),
    instruction: text('instruction'),
    enabled: integer('enabled').default(1),
    pinnedOrder: integer('pinned_order'),
    deletedAt: text('deleted_at'),
    defaultHash: text('default_hash'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_skills_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const triggersTable = sqliteTable(
  'triggers',
  {
    id: text('id').primaryKey(),
    triggerType: text('trigger_type', { enum: ['time'] }),
    triggerTime: text('trigger_time'),
    promptId: text('prompt_id'),
    isEnabled: integer('is_enabled').default(1),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_triggers_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const modelProfilesTable = sqliteTable(
  'model_profiles',
  {
    // PowerSync requires 'id' as the PK column name in the DB.
    // Drizzle field name is 'modelId' for TypeScript access.
    modelId: text('id').primaryKey(),
    temperature: real('temperature'),
    maxSteps: integer('max_steps'),
    maxAttempts: integer('max_attempts'),
    nudgeThreshold: integer('nudge_threshold'),
    useSystemMessageModeDeveloper: integer('use_system_message_mode_developer').default(0),
    toolsOverride: text('tools_override'),
    linkPreviewsOverride: text('link_previews_override'),
    chatModeAddendum: text('chat_mode_addendum'),
    searchModeAddendum: text('search_mode_addendum'),
    researchModeAddendum: text('research_mode_addendum'),
    citationReinforcementEnabled: integer('citation_reinforcement_enabled').default(0),
    citationReinforcementPrompt: text('citation_reinforcement_prompt'),
    nudgeFinalStep: text('nudge_final_step'),
    nudgePreventive: text('nudge_preventive'),
    nudgeRetry: text('nudge_retry'),
    nudgeSearchFinalStep: text('nudge_search_final_step'),
    nudgeSearchPreventive: text('nudge_search_preventive'),
    nudgeSearchRetry: text('nudge_search_retry'),
    providerOptions: text('provider_options', { mode: 'json' }).$type<Record<string, unknown>>(),
    defaultHash: text('default_hash'),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_model_profiles_active')
      .on(table.modelId)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

/** Synced via PowerSync. No token. Used for device list and revoke access. */
export const devicesTable = sqliteTable('devices', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  name: text('name'),
  trusted: integer('trusted'),
  approvalPending: integer('approval_pending'),
  publicKey: text('public_key'),
  mlkemPublicKey: text('mlkem_public_key'),
  lastSeen: text('last_seen'),
  createdAt: text('created_at'),
  revokedAt: text('revoked_at'),
  // Discriminates normal devices, iroh bridge devices (ACP/MCP), and CLI account clients. Mirrors the backend
  // `device_type` enum ('normal' | 'bridge' | 'cli', default 'normal'). Nullable here: this is the
  // frontend half of the two-PR synced-column deploy — the `SELECT *` devices sync rule only
  // replicates it once the backend migration that adds this column deploys and the PowerSync
  // Cloud rules refresh. Until then it stays null cross-device and reads as a normal device,
  // never errors.
  deviceType: text('device_type', { enum: ['normal', 'bridge', 'cli'] }),
  // iroh P2P endpoint identity. Set via the backend node-id routes (self-enroll or the
  // canary-gated attestation), then synced down.
  // Deploy ordering: this is the frontend half of the two-PR synced-column deploy — the
  // `SELECT *` devices sync rule only replicates these once the backend migration that adds
  // them deploys and the PowerSync Cloud rules are refreshed. Until then nodeId stays null
  // cross-device — pairing is inert, never errors.
  nodeId: text('node_id'),
  nodeIdAttestedAt: text('node_id_attested_at'),
})

/** Synced via PowerSync. User-created ACP agents only. `isSystem` is always 0; built-ins and system agents are not rows. */
export const agentsTable = sqliteTable(
  'agents',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    type: text('type', { enum: customAgentTypes }).notNull(),
    // `iroh` dials a peer bridge by NodeId/ticket (carried in `url`); `websocket`
    // is a `ws(s)://` endpoint. Enum is TypeScript-only on a TEXT column — no SQL
    // CHECK — so adding a value needs no migration, and the `SELECT *` sync rule
    // already replicates it.
    transport: text('transport', { enum: ['websocket', 'iroh'] }).notNull(),
    url: text('url').notNull(),
    description: text('description'),
    icon: text('icon'),
    enabled: integer('enabled').default(1).notNull(),
    deletedAt: text('deleted_at'),
    userId: text('user_id'),
  },
  (table) => [
    index('idx_agents_active')
      .on(table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

/** Local-only table for system-provided ACP agents (e.g. Haystack), hydrated from backend `/agents` discovery. */
export const agentsSystemTable = sqliteTable('agents_system', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type', { enum: systemAgentTypes }).notNull(),
  transport: text('transport', { enum: ['websocket', 'iroh', 'http'] }).notNull(),
  url: text('url').notNull(),
  description: text('description'),
  icon: text('icon'),
  fetchedAt: text('fetched_at').notNull(),
  /** 1 on the agent the discovery response names as `defaultAgentId`. Null on
   *  rows written before the column existed, which reads as "not the default". */
  isDefault: integer('is_default'),
})

/** Local-only table for ACP agent credentials (synced or system). Never leaves the device. */
export const agentsSecretsTable = sqliteTable('agents_secrets', {
  agentId: text('id').primaryKey(),
  apiKey: text('api_key'),
  authMethod: text('auth_method'),
})

/*
 * Local-only copies of what the org gives the signed-in member, from `GET /v1/org/resources`. Each
 * refresh replaces their contents, and none of them holds a key. See `src/org/org-resources-sync.ts`.
 */

/** The org's policies: `id` is the policy key, `value` its stored text. */
export const orgPoliciesTable = sqliteTable('org_policies', {
  id: text('id').primaryKey(),
  value: text('value').notNull(),
})

/** The catalog models the admin turned off, by slug. */
export const orgDisabledCatalogModelsTable = sqliteTable('org_disabled_catalog_models', {
  id: text('id').primaryKey(),
})

/**
 * The org models the member may pick. `id` is the pick id, `org:<id>`. `provider` is the type of the
 * connection the model runs on, for its label and icon; null on a row fetched before it was sent, or for a
 * type this build doesn't know.
 */
export const orgModelsTable = sqliteTable('org_models', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  provider: text('provider', { enum: orgCreatableProviderTypes }),
  vendor: text('vendor'),
  description: text('description'),
  wire: text('wire', { enum: ['openai', 'anthropic'] }).notNull(),
  toolUsage: integer('tool_usage').notNull(),
  isConfidential: integer('is_confidential').notNull(),
  startWithReasoning: integer('start_with_reasoning').notNull(),
  reasoningEffort: text('reasoning_effort'),
  supportsParallelToolCalls: integer('supports_parallel_tool_calls').notNull(),
  contextWindow: integer('context_window'),
  imageSupport: text('image_support', { enum: imageSupportValues }),
})

/** The org's MCP servers. `via_proxy` is 1 when requests go through the backend proxy. */
export const orgMcpServersTable = sqliteTable('org_mcp_servers', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type', { enum: orgMcpServerTypes }).notNull(),
  url: text('url').notNull(),
  viaProxy: integer('via_proxy').notNull(),
})

/** The org's skills. `name` is the slash slug. */
export const orgSkillsTable = sqliteTable('org_skills', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  label: text('label'),
  description: text('description'),
  instruction: text('instruction').notNull(),
})

/** The org agents the member may use. `capabilities` is the agent's capabilities snapshot. */
export const orgAgentsTable = sqliteTable('org_agents', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  icon: text('icon'),
  url: text('url').notNull(),
  category: text('category', { enum: orgAgentCategories }).notNull(),
  capabilities: text('capabilities', { mode: 'json' }).$type<OrgAgentCapabilities | null>(),
  type: text('type', { enum: orgAgentTypes }).notNull(),
  /** Null on a row stored before the column existed, until the next refresh rewrites it. */
  origin: text('origin', { enum: orgResourceOrigins }),
})
