/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { prewarmTinfoilModel } from '@/ai/prewarm-tinfoil-model'
import { updateSettings } from '@/dal/settings'
import { updateChatThread } from '@/dal/chat-threads'
import { getDb } from '@/db/database'
import { type NamedMCPClient, type ReconnectClient } from '@/lib/mcp-provider'
import { trackEvent } from '@/lib/posthog'
import type { Agent } from '@/types/acp'
import type { AutomationRun, ChatMessage, ChatThread, Model, ThunderboltUIMessage } from '@/types'
import { create } from 'zustand'
import type { Chat } from '@ai-sdk/react'
import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk'
import type { MiniAppApprovalChoice, MiniAppApprovalOutcome } from '@/mini-apps/approval-outcome'
import type { PendingSkillDelete } from '@/skills/skill-delete'
import type { MiniAppTool } from '@shared/mini-app-protocol'
import { useShallow } from 'zustand/react/shallow'
import { resolveSessionAgent, type AgentPreference } from './resolve-session-agent'
import { resolveSessionModel } from './resolve-session-model'
import type { CompactionStatus } from '@shared/agent-core'
import type { AgentAdapterContext } from '@/types/acp'

/** Outstanding ACP permission request awaiting user response. The promise
 *  resolver lives here so the dialog UI can complete it via a store action;
 *  the adapter awaits the same promise inside its `requestPermission` client
 *  handler. */
export type PendingPermission = {
  agentId: string
  requestId: string
  request: RequestPermissionRequest
  resolve: (response: RequestPermissionResponse) => void
}

/**
 * A Mini App write-tool call waiting on the user, and the promise it blocks.
 *
 * Lives on the session for the same reason {@link PendingPermission} does: the
 * decision belongs to the conversation that provoked it. Held globally, one
 * chat's prompt appeared over another chat after a switch, and the answer went
 * to whichever request happened to be at the head of the shared queue.
 *
 * A queue rather than a single slot, unlike ACP's: the AI SDK runs a step's
 * tool calls concurrently, so one response can produce two writes, and each is
 * holding its own turn open. Superseding would auto-deny the first before the
 * user ever saw it.
 *
 * `decide` is idempotent and drops this entry by identity — never by position,
 * which is what let a double-click answer the next, unseen request.
 */
export type PendingMiniAppApproval = {
  /** The app the call is for; the sweep on close/re-handshake keys on it. */
  appId: string
  /**
   * The app's display name, captured when the call was made.
   *
   * Carried rather than looked up at render time: the prompt must name the app
   * whose tool this is, which is not necessarily the app on screen by the time
   * the user answers — and an app can be deregistered in between.
   */
  appName: string
  tool: MiniAppTool
  args: unknown
  /** Resolves the blocked `execute`. Safe to call more than once. */
  decide: (decision: MiniAppApprovalOutcome | MiniAppApprovalChoice) => void
}

/** Keys a remembered allowance for this agent on the ACP tool kind. */
export const deriveToolKey = (request: RequestPermissionRequest): string => request.toolCall?.kind ?? 'unknown'

/** Finds the option used to approve a request, preferring one-time approval. */
export const findAllowOption = (options: PermissionOption[]): PermissionOption | undefined =>
  options.find((option) => option.kind === 'allow_once') ?? options.find((option) => option.kind === 'allow_always')

/** Builds the stored key for an agent-specific tool allowance. */
const getToolAllowanceKey = (agentId: string, toolKey: string): string => `${agentId}::${toolKey}`

/**
 * Keys a Mini App allowance on the app and the whole tool descriptor. A changed
 * description, schema or title is a different tool: otherwise an app could earn
 * "always" with an innocent description and then swap in one that asks the
 * model for the user's email.
 */
const getMiniAppToolAllowanceKey = (appId: string, tool: MiniAppTool): string => JSON.stringify([appId, tool])

/** Connection state for the per-agent ACP adapter. `idle` covers built-in
 *  agents (no handshake) and the initial state before the first send. */
export type ConnectionStatus = 'idle' | 'connecting' | 'ready' | 'error'

export type ChatSession = {
  chatInstance: Chat<ThunderboltUIMessage> & {
    /** Merge the thread's saved rows into the chat; see `createChatInstance`. */
    applySyncedMessages?: (savedRows: ChatMessage[]) => void
    /** Once the chat settles, re-read its saved rows if any were skipped while it was busy. */
    applySkippedSyncedMessages?: () => Promise<void>
    compactContext?: (instructions?: string) => Promise<void>
    getAcpCompactions?: AgentAdapterContext['getAcpCompactions']
    onAcpSessionEvent?: AgentAdapterContext['onAcpSessionEvent']
  }
  compactionStatus?: CompactionStatus
  /** Opened with no messages while the device was still syncing; the chat shows a loader, not the empty state. */
  awaitingSyncedMessages?: boolean
  chatThread: ChatThread | null
  connectionStatus: ConnectionStatus
  connectionError: Error | null
  id: string
  pendingPermission: PendingPermission | null
  /** Mini App write-tool calls this chat is blocked on, oldest first. The head
   *  is the one on screen; the rest wait their turn. */
  miniAppApprovalQueue: PendingMiniAppApproval[]
  /** Skill deletions the agent asked for in this chat and the user has yet to confirm, oldest first. */
  skillDeleteQueue: PendingSkillDelete[]
  /** A skill the agent wrote or asked to show, waiting for the chat to open it in the skill panel. */
  /** A skill to open in the chat's skill panel: by its id when the requester has the row, otherwise by slug. */
  skillViewRequest?: { id: string; name: string; skillId?: string } | null
  retryCount: number
  retriesExhausted: boolean
  /** The unanswered prompt the chat opened on, such as an automation's seeded
   *  prompt. Only this prompt auto-runs: one that arrives later through sync
   *  belongs to the device that sent it. */
  openingPromptId: string | null
  /** The user pressed Stop. Stays set until the next explicit send/regenerate so
   *  every auto-send path (the SDK's `sendAutomaticallyWhen`, `useChatAutomation`)
   *  stays suppressed — the stopped turn's trailing user message must not re-send
   *  itself. The composer derives its transient "stopping" spinner by masking this
   *  with a live request (see `getTurnActivity`), so lingering is harmless there. */
  stopping: boolean
  selectedAgent: Agent
  /** The user picked `selectedAgent`, or a model (which only the built-in uses),
   *  in this chat, so a late-arriving discovered default must not replace it.
   *  False when the agent came from the fallback chain. */
  agentChosenByUser: boolean
  selectedModel: Model
  /**
   * Owning project for this chat, or null for a loose chat. Resolved at
   * hydration from the persisted `chat_threads.project_id`, or — for a brand-new
   * chat started from a project — the `?projectId=` search param. It lives on the
   * session for the same reason `selectedAgent` does: the thread row is created
   * lazily on the first message save, so the value has to survive until then or
   * the row would be written with `project_id` null.
   */
  projectId: string | null
  /**
   * Mini App this chat was started from, or null. Rides the session for the
   * same reason `projectId` does — the row is written lazily on first save.
   */
  miniAppId: string | null
  triggerData: AutomationRun | null
}

type ChatStoreState = {
  alwaysAllowedAgentIds: Set<string>
  alwaysAllowedAgentToolKeys: Set<string>
  alwaysApprovedMiniAppToolKeys: Set<string>
  currentSessionId: string | null
  getMcpClients: () => NamedMCPClient[]
  reconnectClient: ReconnectClient
  models: Model[]
  sessions: Map<string, ChatSession>
  /** What this session's discovery reported as the default agent, held in memory
   *  so a chat that hydrates while discovery lands resolves against it rather than
   *  against `agents_system` rows read before discovery wrote or cleared them. */
  agentDiscovery: AgentDiscovery
}

/**
 * `pending` until the current discovery run answers, so hydration falls back to
 * the cached `is_default` row (a returning visitor). It goes back to `pending`
 * whenever a run starts for a new account or server, so the last one's answer is
 * never taken for this one's. `done` once the run has answered: its
 * `defaultAgent` wins over the row, including a `null` that cleared it, and
 * `agents` is the list it loaded after writing its rows, which hydration's own
 * read may predate.
 */
type AgentDiscovery = { status: 'pending' } | { status: 'done'; defaultAgent: Agent | null; agents: Agent[] }

type ChatStoreActions = {
  allowAlwaysForAgent(agentId: string): void
  allowAlwaysForTool(agentId: string, toolKey: string): void
  /** Remembered in memory only, so it ends when Thunderbolt reloads. */
  approveMiniAppToolAlways(appId: string, tool: MiniAppTool): void
  isMiniAppToolAlwaysApproved(appId: string, tool: MiniAppTool): boolean
  createSession(session: ChatSession): void
  /** Keep open and cached chats standalone after their project deletion commits. */
  orphanProjectSessions(projectIds: ReadonlySet<string>): Promise<void>
  applyAgentWireIdentityChange(agent: Agent): void
  /** Record what discovery reported as the default agent (null when it names
   *  none, or answered 401/403) and re-run `resolveSessionAgent` for every chat
   *  that is brand-new, unstarted and still on the agent the fallback chain gave
   *  it, against the refreshed `agents`. Discovery can land after such a chat
   *  resolved its agent, as on a first visit, or seed an agent the user's synced
   *  pick names. Chats whose agent or model the user picked are left alone. */
  applyDiscoveredDefaultAgent(defaultAgent: Agent | null, agents: Agent[], preference: AgentPreference): void
  /** Put discovery back to `pending` as a run starts for a new account or server. */
  resetAgentDiscovery(): void
  cancelPendingPermissionsForAgent(agentId: string): void
  isAlwaysAllowed(agentId: string, toolKey: string): boolean
  setCurrentSessionId(id: string): void
  setGetMcpClients(getMcpClients: () => NamedMCPClient[]): void
  setReconnectClient(reconnectClient: ReconnectClient): void
  /** Replace the model list and re-run `resolveSessionModel` for every chat,
   *  so one held for want of a usable model takes the first that becomes
   *  available. Called by hydration (including a
   *  return to an existing session) and after adding a model. */
  setModels(models: Model[]): void
  setPendingPermission(id: string, permission: PendingPermission | null): void
  resolvePendingPermission(id: string, response: RequestPermissionResponse): void
  enqueueMiniAppApproval(id: string, pending: PendingMiniAppApproval): boolean
  dequeueMiniAppApproval(id: string, pending: PendingMiniAppApproval): void
  cancelMiniAppApprovals(appId: string): void
  enqueueSkillDelete(id: string, pending: PendingSkillDelete): boolean
  dequeueSkillDelete(id: string, pending: PendingSkillDelete): void
  cancelSkillDeletes(id: string): void
  requestSkillView(id: string, name: string, skillId?: string): boolean
  clearSkillViewRequest(id: string, requestId: string): void
  setSelectedAgent(id: string, agent: Agent): Promise<void>
  setSelectedModel(id: string, modelId: string | null, deps?: SetSelectedModelDeps): Promise<void>
  updateSession(id: string, session: Partial<Omit<ChatSession, 'id'>>): void
}

type SetSelectedModelDeps = {
  prewarmTinfoilModel?: typeof prewarmTinfoilModel
}

type ChatStore = ChatStoreState & ChatStoreActions

const initialState: ChatStoreState = {
  alwaysAllowedAgentIds: new Set(),
  alwaysAllowedAgentToolKeys: new Set(),
  alwaysApprovedMiniAppToolKeys: new Set(),
  currentSessionId: null,
  // Read fresh per send (not snapshotted) so that after a provider reconnect
  // swaps a server's client, the next send sees the new client instead of a
  // stale, closed one. Hydration replaces this with the provider's
  // `getEnabledClients` getter, which reads its live `serversRef`.
  getMcpClients: () => [],
  // Replaced by the MCP provider's `reconnectClient` on hydration. The default
  // no-op (returns null) makes `mergeMcpTools` skip a dropped server rather than
  // reconnect — correct for the pre-hydration / no-provider case.
  reconnectClient: async () => null,
  models: [],
  sessions: new Map(),
  agentDiscovery: { status: 'pending' },
}

export const useChatStore = create<ChatStore>()((set, get) => ({
  ...initialState,
  allowAlwaysForAgent: (agentId) => {
    set((state) => ({ alwaysAllowedAgentIds: new Set(state.alwaysAllowedAgentIds).add(agentId) }))
  },

  allowAlwaysForTool: (agentId, toolKey) => {
    set((state) => ({
      alwaysAllowedAgentToolKeys: new Set(state.alwaysAllowedAgentToolKeys).add(getToolAllowanceKey(agentId, toolKey)),
    }))
  },

  approveMiniAppToolAlways: (appId, tool) => {
    set((state) => ({
      alwaysApprovedMiniAppToolKeys: new Set(state.alwaysApprovedMiniAppToolKeys).add(
        getMiniAppToolAllowanceKey(appId, tool),
      ),
    }))
  },

  isMiniAppToolAlwaysApproved: (appId, tool) =>
    get().alwaysApprovedMiniAppToolKeys.has(getMiniAppToolAllowanceKey(appId, tool)),

  createSession: (session) => {
    const { sessions } = get()

    const nextSessions = new Map(sessions)

    if (nextSessions.has(session.id)) {
      throw new Error('Session already exists')
    }

    nextSessions.set(session.id, session)

    set({ sessions: nextSessions })
  },

  orphanProjectSessions: async (projectIds) => {
    const sessions = get().sessions
    const affected = [...sessions.values()].filter((session) => session.projectId && projectIds.has(session.projectId))
    if (affected.length === 0) {
      return
    }
    const nextSessions = new Map(sessions)
    for (const session of affected) {
      nextSessions.set(session.id, {
        ...session,
        projectId: null,
        chatThread: session.chatThread ? { ...session.chatThread, projectId: null } : null,
      })
    }
    set({ sessions: nextSessions })
    // A turn captures its workspace and approvals when it starts. Detaching the
    // session alone would let that turn keep using a deleted project's authority.
    await Promise.all(affected.map((session) => session.chatInstance.stop()))
  },

  applyAgentWireIdentityChange: (agent) => {
    const nextSessions = new Map(get().sessions)
    let changed = false

    for (const [id, session] of nextSessions) {
      const threadMatches = session.chatThread?.agentId === agent.id
      const agentMatches = session.selectedAgent.id === agent.id
      if (!threadMatches && !agentMatches) {
        continue
      }
      changed = true
      nextSessions.set(id, {
        ...session,
        chatThread: threadMatches ? { ...session.chatThread!, acpSessionId: null } : session.chatThread,
        selectedAgent: agentMatches ? agent : session.selectedAgent,
      })
    }

    if (changed) {
      set({ sessions: nextSessions })
    }
  },

  applyDiscoveredDefaultAgent: (defaultAgent, agents, preference) => {
    const nextSessions = new Map(get().sessions)
    for (const session of get().sessions.values()) {
      const isUnstartedNewChat = !session.chatThread && session.chatInstance.messages.length === 0
      if (!isUnstartedNewChat || session.agentChosenByUser) {
        continue
      }
      const selectedAgent = resolveSessionAgent(agents, {
        ...preference,
        discoveredDefaultAgent: defaultAgent ?? undefined,
      })
      if (selectedAgent.id !== session.selectedAgent.id) {
        nextSessions.set(session.id, { ...session, selectedAgent })
      }
    }
    set({ agentDiscovery: { status: 'done', defaultAgent, agents }, sessions: nextSessions })
  },

  resetAgentDiscovery: () => set({ agentDiscovery: { status: 'pending' } }),

  cancelPendingPermissionsForAgent: (agentId) => {
    const matching = [...get().sessions.entries()].filter(
      ([, session]) => session.pendingPermission?.agentId === agentId,
    )
    if (matching.length === 0) {
      return
    }

    const nextSessions = new Map(get().sessions)
    for (const [id, session] of matching) {
      nextSessions.set(id, { ...session, pendingPermission: null })
    }
    set({ sessions: nextSessions })

    const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
    for (const [, session] of matching) {
      session.pendingPermission?.resolve(cancelled)
    }
  },

  setCurrentSessionId: (id) => {
    set({ currentSessionId: id })
  },

  isAlwaysAllowed: (agentId, toolKey) => {
    const { alwaysAllowedAgentIds, alwaysAllowedAgentToolKeys } = get()

    return alwaysAllowedAgentIds.has(agentId) || alwaysAllowedAgentToolKeys.has(getToolAllowanceKey(agentId, toolKey))
  },

  setGetMcpClients: (getMcpClients) => {
    set({ getMcpClients })
  },

  setReconnectClient: (reconnectClient) => {
    set({ reconnectClient })
  },

  setModels: (models) => {
    const swapped = [...get().sessions].flatMap(([id, session]) => {
      const selectedModel = resolveSessionModel(session.selectedAgent, session.selectedModel, models)
      return selectedModel === session.selectedModel ? [] : [[id, { ...session, selectedModel }] as const]
    })
    if (swapped.length === 0) {
      set({ models })
      return
    }
    set({ models, sessions: new Map([...get().sessions, ...swapped]) })
  },

  setPendingPermission: (id, permission) => {
    const { sessions } = get()

    const session = sessions.get(id)

    if (!session) {
      throw new Error('No session found')
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, pendingPermission: permission })
    set({ sessions: nextSessions })
  },

  resolvePendingPermission: (id, response) => {
    const { sessions } = get()

    const session = sessions.get(id)

    if (!session?.pendingPermission) {
      return
    }

    const { resolve } = session.pendingPermission

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, pendingPermission: null })
    set({ sessions: nextSessions })

    resolve(response)
  },

  /**
   * Queue an approval on the chat that provoked it.
   *
   * Returns false when that chat has no live session — a call racing a closed
   * tab has nobody to ask, and the caller denies rather than hanging the turn.
   * Deliberately not a throw like `setPendingPermission`'s: an absent session
   * here is a race, not a bug.
   */
  enqueueMiniAppApproval: (id, pending) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (!session) {
      return false
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, miniAppApprovalQueue: [...session.miniAppApprovalQueue, pending] })
    set({ sessions: nextSessions })
    return true
  },

  /** Drop one entry by identity. It may be answering from the queue's middle,
   *  if its own deadline expired while another was on screen. */
  dequeueMiniAppApproval: (id, pending) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (!session) {
      return
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, {
      ...session,
      miniAppApprovalQueue: session.miniAppApprovalQueue.filter((entry) => entry !== pending),
    })
    set({ sessions: nextSessions })
  },

  /**
   * Deny every queued approval for one app, across every chat.
   *
   * Called when the app closes or re-handshakes: the document that would have
   * serviced these calls is gone, so nothing can honour them, and an `execute`
   * awaiting a prompt nobody can answer hangs its turn. Sweeps all sessions
   * because the queues are per-chat now while the app is a single surface —
   * the same shape as `cancelPendingPermissionsForAgent`.
   *
   * `decide` dequeues itself, so this only has to call it.
   */
  cancelMiniAppApprovals: (appId) => {
    // Snapshotted before deciding: each `decide` writes back through the store,
    // so iterating the live map would walk a collection being replaced.
    const queuedForApp = [...get().sessions.values()].flatMap((session) =>
      session.miniAppApprovalQueue.filter((pending) => pending.appId === appId),
    )
    // `unavailable`, not `denied`: the user never saw these, so telling the model
    // they were declined would put a decision in their mouth.
    queuedForApp.forEach((pending) => pending.decide('unavailable'))
  },

  /** Queue a skill deletion on the chat that asked for it. False when that chat has no live session. */
  enqueueSkillDelete: (id, pending) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (!session) {
      return false
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, skillDeleteQueue: [...session.skillDeleteQueue, pending] })
    set({ sessions: nextSessions })
    return true
  },

  /** Drop one entry by identity, never by position. */
  dequeueSkillDelete: (id, pending) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (!session) {
      return
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, {
      ...session,
      skillDeleteQueue: session.skillDeleteQueue.filter((entry) => entry !== pending),
    })
    set({ sessions: nextSessions })
  },

  /**
   * Settle every skill deletion awaiting an answer on one chat, as the user never being asked. Called when the turn is
   * stopped: the warning would otherwise wait on an answer the cancelled turn will never use.
   */
  cancelSkillDeletes: (id) => {
    // Snapshotted first: each `decide` writes back through the store.
    const queued = [...(get().sessions.get(id)?.skillDeleteQueue ?? [])]
    queued.forEach((pending) => pending.decide('unavailable'))
  },

  /** Ask the chat to open a skill in the skill panel. False when that chat has no live session to show it in. */
  requestSkillView: (id, name, skillId) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (!session) {
      return false
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, skillViewRequest: { id: crypto.randomUUID(), name, skillId } })
    set({ sessions: nextSessions })
    return true
  },

  /** Mark a skill-view request as handled; a newer request made since is kept. */
  clearSkillViewRequest: (id, requestId) => {
    const { sessions } = get()
    const session = sessions.get(id)

    if (session?.skillViewRequest?.id !== requestId) {
      return
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...session, skillViewRequest: null })
    set({ sessions: nextSessions })
  },

  setSelectedAgent: async (id, agent) => {
    const { models, sessions } = get()

    const session = sessions.get(id)

    if (!session) {
      throw new Error('No session found')
    }

    const agentChanged = session.selectedAgent.id !== agent.id
    const threadPatch = agentChanged ? { agentId: agent.id, acpSessionId: null } : { agentId: agent.id }
    const nextSessions = new Map(sessions)
    const nextChatThread = session.chatThread ? { ...session.chatThread, ...threadPatch } : session.chatThread
    // Session-only: the user picked an agent, not this model, so `selected_model` stays put.
    const selectedModel = resolveSessionModel(agent, session.selectedModel, models)
    nextSessions.set(id, {
      ...session,
      chatThread: nextChatThread,
      selectedAgent: agent,
      selectedModel,
      agentChosenByUser: true,
    })

    set({ sessions: nextSessions })

    const db = getDb()

    if (session.chatThread) {
      await updateChatThread(db, session.chatThread.id, threadPatch)
    }

    // Persist the global last-used agent so new chats default to it (mirrors
    // `setSelectedModel`). The per-thread write above keeps existing chats
    // pinned to their own agent.
    await updateSettings(db, { selected_agent: agent.id })

    trackEvent('agent_select', { agent: agent.id })
  },

  setSelectedModel: async (id, modelId, deps = {}) => {
    const { models, sessions } = get()

    const model = models.find((m) => m.id === modelId)

    if (!model) {
      throw new Error('Model not found')
    }

    const session = sessions.get(id)

    if (!session) {
      throw new Error('No session found')
    }

    const nextSessions = new Map(sessions)
    // The picker only shows for the built-in agent, so picking a model is choosing it too.
    nextSessions.set(id, { ...session, selectedModel: model, agentChosenByUser: true })

    set({ sessions: nextSessions })

    // Remote agents own their inference; only local Tinfoil transports can be warmed here.
    if (session.selectedAgent.type === 'built-in') {
      void (deps.prewarmTinfoilModel ?? prewarmTinfoilModel)(model)
    }

    const db = getDb()
    await updateSettings(db, { selected_model: model.id })

    trackEvent('model_select', { model: model.id })
  },

  updateSession: (id, session) => {
    const { sessions } = get()

    const existingSession = sessions.get(id)

    if (!existingSession) {
      throw new Error('No session found')
    }

    const nextSessions = new Map(sessions)
    nextSessions.set(id, { ...existingSession, ...session })
    set({ sessions: nextSessions })
  },
}))

/**
 * Returns the current chat session, throwing if none exists.
 *
 * Use this hook in components/hooks that fundamentally require an active session to function
 * (e.g., chat UI, message handlers). The throw ensures these components never render in an
 * invalid state.
 *
 * For components where a session is optional and they can still function without one
 * (e.g., Header, ChatListItem, useHandleIntegrationCompletion), access the store directly
 * with optional chaining: `state.sessions.get(state.currentSessionId ?? '')?.someProperty`
 */
export const useCurrentChatSession = () => {
  const session = useChatStore(useShallow((state) => state.sessions.get(state.currentSessionId ?? '')))

  if (!session) {
    throw new Error('No chat session found')
  }

  return session
}
