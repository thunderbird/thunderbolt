/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultChatTitle } from '@/lib/constants'

import { useDatabase, useHttpClient } from '@/contexts'
import { useProxyFetchGetter } from '@/lib/proxy-fetch-context'
import {
  composeAllAgents,
  getAllAgents,
  getAllSystemAgents,
  getAvailableModels,
  getChatMessages,
  getChatThread,
  getDefaultModelForThread,
  getSelectedModel,
  getSettings,
  getTriggerPromptForThread,
  isChatThreadDeleted,
  saveMessagesWithContextUpdate,
  saveStreamingAssistantMessage,
} from '@/dal'
import { builtInAgent } from '@/defaults/agents'
import { customRowToAgent, systemRowToAgent } from '@/dal/agents'
import { getAllOrgAgents, orgRowToAgent } from '@/dal/org-agents'
import { getOrCreateChatThread, updateChatThread } from '@/dal/chat-threads'
import { useConfigStore } from '@/api/config-store'
import { getOrgPolicies } from '@/dal/org-policies'
import { isBuiltInAgentIncluded } from '@/org/agent-policies'
import { markChatReady } from '@/lib/init-timing'
import { useMCP } from '@/lib/mcp-provider'
import { trackEvent } from '@/lib/posthog'
import { generateTitle, titleSourceText } from '@/lib/title-generator'
import { convertDbChatMessageToUIMessage } from '@/lib/utils'
import type { Model, SaveMessagesFunction, SaveStreamingMessageFunction, ThunderboltUIMessage } from '@/types'
import type { Agent } from '@/types/acp'
import { useCallback, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { wantsNewChatIfMissing } from '@/lib/desktop-chat-link'
import { useChatStore } from './chat-store'
import { endsWithEmptyReply } from './synced-messages'
import { getOpeningPromptId } from './use-chat-automation'
import { withChatThreadWrite } from './chat-thread-write'
import { createChatInstance } from './chat-instance'
import { resolveSessionAgent } from './resolve-session-agent'
import { resolveSessionModel } from './resolve-session-model'
import { prewarmTinfoilModel } from '@/ai/prewarm-tinfoil-model'
import { waitForSyncCatchUp as defaultWaitForSyncCatchUp } from '@/db/powersync/sync-state'

type UseHydrateChatStoreParams = {
  id: string
  isNew: boolean
  /** Project a brand-new chat starts in, taken from `?projectId=` by the route.
   *  Passed in rather than read from `window.location` so the value is part of
   *  this hook's inputs and can be tested. */
  projectId?: string | null
  /** Injected for tests; see {@link defaultWaitForSyncCatchUp}. */
  waitForSyncCatchUp?: () => Promise<void> | null
}

/**
 * Reports the time from navigation start until the first chat is usable
 * (startup telemetry). Fires at most once per app session.
 */
const trackChatReadyOnce = () => {
  const chatReadyMs = markChatReady()
  if (chatReadyMs !== null) {
    trackEvent('app_chat_ready', { chat_ready_ms: Math.round(chatReadyMs) })
  }
}

/**
 * Warm the selected Tinfoil enclave off the critical path so the first send skips
 * the attestation handshake. Built-in agent only — ACP agents route over the
 * wire and never touch the local model pipeline, so it's a no-op for them (and
 * {@link prewarmTinfoilModel} further no-ops for other providers and unavailable
 * managed models). Fire-and-forget.
 */
const maybePrewarmBuiltInAgent = (agent: Agent, model: Model) => {
  if (agent.type === 'built-in') {
    void prewarmTinfoilModel(model)
  }
}

/** How long a missing chat waits for a running sync before it counts as gone. Offline, the sync never lands. */
const missingChatSyncWaitMs = 5000

export const useHydrateChatStore = ({
  id,
  isNew,
  projectId: newChatProjectId = null,
  waitForSyncCatchUp = defaultWaitForSyncCatchUp,
}: UseHydrateChatStoreParams) => {
  const db = useDatabase()
  const httpClient = useHttpClient()
  const getProxyFetch = useProxyFetchGetter()
  const navigate = useNavigate()
  const newChatIfMissing = wantsNewChatIfMissing(useLocation().state)

  const [isReady, setIsReady] = useState(false)

  const { getEnabledClients, reconnectClient } = useMCP()

  const updateThreadTitle = async (messages: ThunderboltUIMessage[], threadId: string) => {
    const firstUserMessage = messages.find((msg) => msg.role === 'user')
    if (!firstUserMessage) {
      return
    }

    const textContent = titleSourceText(firstUserMessage)

    if (!textContent) {
      return
    }

    const title = generateTitle(textContent)
    await updateChatThread(db, threadId, { title })
  }

  const saveMessages: SaveMessagesFunction = async ({ id, messages, updateContext = true }) => {
    const { updateSession } = useChatStore.getState()
    // Read the session inside the queue so a move that ran before creation is
    // included in the insert; a later move waits until the row exists.
    const { session, thread } = await withChatThreadWrite(id, async () => {
      const { sessions } = useChatStore.getState()

      const session = sessions.get(id)

      if (!session) {
        throw new Error('No session found')
      }

      // Fetch thread info to check if we need to generate a title.
      // Pass `selectedAgent.id` so a brand-new thread is created with the user's
      // currently-selected agent — otherwise the row would default to `null`
      // and a reload would silently fall back to the built-in agent.
      const thread = await getOrCreateChatThread(db, id, session.selectedModel.id, {
        agentId: session.selectedAgent.id,
        // Stamped here rather than at navigation time: the row is created lazily
        // on this first save, so both must ride the session to reach it.
        projectId: session.projectId,
        miniAppId: session.miniAppId,
      })
      return { session, thread }
    })

    // Save messages and update context size using DAL
    await saveMessagesWithContextUpdate(db, id, messages, { updateContext })

    // Generate title in background if needed
    if (thread?.title === defaultChatTitle) {
      // A prompt save contains only the tail; the title still comes from the first prompt.
      const transcript = session.chatInstance.messages
      updateThreadTitle(transcript.length > 0 ? transcript : messages, id)
    }

    if (!session.chatThread) {
      updateSession(id, { chatThread: thread })
      navigate(`/chats/${id}`, { relative: 'path' })
    }
  }

  /**
   * Crash-recovery save for the in-flight assistant message during streaming.
   * Deliberately bypasses {@link saveMessages}: the thread already exists and is
   * navigated to by the time the assistant streams, so the thread create / title
   * / navigation work — and the DAL's redundant thread + last-message SELECTs —
   * are all avoidable per token. The authoritative complete save runs in the
   * chat instance's `onFinish` via {@link saveMessages}.
   */
  const saveStreamingMessage: SaveStreamingMessageFunction = useCallback(
    async ({ threadId, message, parentId }) => {
      await saveStreamingAssistantMessage(db, threadId, message, parentId)
    },
    [db],
  )

  /**
   * A chat opened before its messages finished downloading read only part of them.
   * Merge what has landed once the sync completes, then stop showing the chat as waiting.
   */
  const mergeMessagesSyncedAfterOpen = async (syncCatchUp: Promise<void>) => {
    await syncCatchUp
    const savedRows = await getChatMessages(db, id)
    useChatStore.getState().sessions.get(id)?.chatInstance.applySyncedMessages?.(savedRows)
    useChatStore.getState().updateSession(id, { awaitingSyncedMessages: false })
  }

  /** Re-reads the thread once a running sync lands, or after {@link missingChatSyncWaitMs}, whichever is first. */
  const readThreadAfterSync = async (syncCatchUp: Promise<void> | null) => {
    if (!syncCatchUp) {
      return null
    }
    await Promise.race([syncCatchUp, new Promise((resolve) => setTimeout(resolve, missingChatSyncWaitMs))])
    return getChatThread(db, id)
  }

  const hydrateChatStore = async (signal?: AbortSignal) => {
    if (signal?.aborted) {
      return
    }
    const { createSession, sessions, setCurrentSessionId, setGetMcpClients, setReconnectClient, setModels } =
      useChatStore.getState()

    // Check if this ID belongs to a deleted chat - redirect to 404 if so
    const isDeleted = !isNew && (await isChatThreadDeleted(db, id))
    if (signal?.aborted) {
      return
    }
    if (isDeleted) {
      navigate('/not-found', { replace: true })
      return
    }

    // If the session already exists, set the current session id and update the mcp clients and models
    if (sessions.has(id)) {
      const models = await getAvailableModels(db)
      if (signal?.aborted) {
        return
      }
      const membershipRefresh = await withChatThreadWrite(id, async () => {
        const chatThread = isNew ? null : await getChatThread(db, id)
        if (signal?.aborted || !chatThread) {
          return
        }
        const currentSession = useChatStore.getState().sessions.get(id)!
        if (chatThread.projectId === currentSession.projectId) {
          return
        }
        useChatStore.getState().updateSession(id, { chatThread, projectId: chatThread.projectId })
        // Stop aborts synchronously, but saves through this same queue. Await
        // that persistence after releasing the membership write lock.
        return { stopped: currentSession.chatInstance.stop() }
      })
      await membershipRefresh?.stopped
      if (signal?.aborted) {
        return
      }

      setCurrentSessionId(id)
      // Store the provider's getter (not a snapshot) so each send reads the
      // current connected clients, including any swapped in by a reconnect.
      setGetMcpClients(getEnabledClients)
      setReconnectClient(reconnectClient)
      setModels(models)

      setIsReady(true)
      trackChatReadyOnce()
      // `sessions.has(id)` above guarantees the session is present.
      const existingSession = sessions.get(id)!
      maybePrewarmBuiltInAgent(existingSession.selectedAgent, existingSession.selectedModel)

      return
    }

    // Taken before the reads below, so a sync that lands while they run is still caught.
    const syncCatchUp = isNew ? null : waitForSyncCatchUp()

    // New IDs are minted locally and have no history. Read the selected model
    // directly, and start independent reads together instead of gating on settings.
    const readHydrationData = () =>
      Promise.all([
        getSettings(db, { selected_model: String, selected_agent: String }),
        isNew ? getSelectedModel(db) : getDefaultModelForThread(db, id),
        isNew ? null : getChatThread(db, id),
        isNew ? [] : getChatMessages(db, id),
        getAvailableModels(db),
        isNew ? null : getTriggerPromptForThread(db, id),
        getAllAgents(db),
        getAllSystemAgents(db),
        getAllOrgAgents(db),
        getOrgPolicies(db),
      ])
    const firstRead = await readHydrationData()
    if (signal?.aborted) {
      return
    }

    // A missing chat may only be one this device has not synced yet: give a running sync a short
    // chance to bring it before deciding it is gone. The thread's model, messages, trigger and the
    // agent rows may have synced alongside it, so everything is read again rather than only the thread.
    const syncedInLater = !isNew && !firstRead[2] && !!(await readThreadAfterSync(syncCatchUp))
    if (signal?.aborted) {
      return
    }
    const [
      settings,
      defaultModel,
      chatThread,
      initialMessages,
      models,
      triggerData,
      customAgentRows,
      systemAgentRows,
      orgAgentRows,
      orgPolicies,
    ] = syncedInLater ? await readHydrationData() : firstRead
    if (signal?.aborted) {
      return
    }

    // Built-in is implicit (lives in code); the DB rows are customs, system and org agents.
    // Respect the deployment's `disableBuiltInAgent` flag and the org's policy so the resolved agent
    // and the dropdown agree on whether the built-in exists.
    const includeBuiltIn = isBuiltInAgentIncluded(useConfigStore.getState().config, orgPolicies)
    const allAgents = composeAllAgents(systemAgentRows.map(systemRowToAgent), customAgentRows.map(customRowToAgent), {
      includeBuiltIn,
      orgAgents: orgAgentRows.map(orgRowToAgent),
    })
    // Only a brand-new chat takes the discovered default; a persisted thread with
    // no agent of its own stays on the fallback chain. Read after the last await
    // so nothing can land between this and `createSession`. Once discovery has
    // answered, its result wins over `agents_system` rows read before it wrote or
    // cleared them; until then the cached `is_default` row stands in.
    const { agentDiscovery } = useChatStore.getState()
    const discoveredDefaultRowId = systemAgentRows.find((row) => row.isDefault === 1)?.id
    const isAllowed = (agent: Agent) => includeBuiltIn || agent.id !== builtInAgent.id
    const discoveredDefault = chatThread
      ? undefined
      : agentDiscovery.status === 'done'
        ? (agentDiscovery.defaultAgent ?? undefined)
        : allAgents.find((agent) => agent.id === discoveredDefaultRowId)
    const discoveredDefaultAgent = discoveredDefault && isAllowed(discoveredDefault) ? discoveredDefault : undefined
    // A finished discovery's own list covers agents its write added after the read above.
    const knownAgents =
      agentDiscovery.status === 'done'
        ? [
            ...allAgents,
            ...agentDiscovery.agents.filter(
              (agent) => isAllowed(agent) && !allAgents.some(({ id }) => id === agent.id),
            ),
          ]
        : allAgents
    const selectedAgent = resolveSessionAgent(knownAgents, {
      threadAgentId: chatThread?.agentId,
      lastUsedAgentId: settings.selectedAgent,
      hasModelPick: !!settings.selectedModel,
      discoveredDefaultAgent,
    })
    const selectedModel = resolveSessionModel(selectedAgent, defaultModel, models)

    // A persisted thread owns its project; a brand-new chat started from a
    // project carries it in the URL (`/chats/new?projectId=…`), which is the only
    // moment that intent exists — nothing has been written yet.
    const projectId = chatThread?.projectId ?? (isNew ? newChatProjectId : null)
    const miniAppId = chatThread?.miniAppId ?? null

    // If chat doesn't exist and this isn't a new chat, redirect to 404, or to a new chat when the
    // desktop link that opened it asked for that.
    if (!chatThread && !isNew) {
      navigate(newChatIfMissing ? '/chats/new' : '/not-found', {
        replace: true,
        state: newChatIfMissing ? { newChatRequestId: uuidv7() } : undefined,
      })
      return
    }

    const initialUiMessages = initialMessages.map(convertDbChatMessageToUIMessage) as ThunderboltUIMessage[]
    const chatInstance = createChatInstance(id, initialUiMessages, saveMessages, httpClient, getProxyFetch)

    const hydratedTrailingEmptyTurn = endsWithEmptyReply(initialUiMessages)

    createSession({
      chatInstance,
      chatThread,
      connectionStatus: 'idle',
      connectionError: null,
      id,
      pendingPermission: null,
      miniAppApprovalQueue: [],
      skillDeleteQueue: [],
      retryCount: 0,
      retriesExhausted: hydratedTrailingEmptyTurn,
      openingPromptId: getOpeningPromptId(initialUiMessages),
      // A saved thread always has messages, so none here means they are still downloading.
      awaitingSyncedMessages: syncCatchUp !== null && initialMessages.length === 0,
      stopping: false,
      // Persisted via `chatThreads.agentId`; resolved above (first available
      // agent when the persisted id no longer matches).
      selectedAgent,
      agentChosenByUser: false,
      selectedModel,
      projectId,
      miniAppId,
      triggerData,
    })

    setCurrentSessionId(id)

    // Store the provider's getter (not a snapshot) so each send reads the
    // current connected clients, including any swapped in by a reconnect.
    setGetMcpClients(getEnabledClients)
    setReconnectClient(reconnectClient)
    setModels(models)

    setIsReady(true)
    trackChatReadyOnce()
    maybePrewarmBuiltInAgent(selectedAgent, selectedModel)

    if (syncCatchUp) {
      void mergeMessagesSyncedAfterOpen(syncCatchUp)
    }
  }

  return { hydrateChatStore, isReady, saveMessages, saveStreamingMessage }
}
