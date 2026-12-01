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
import { customRowToAgent, systemRowToAgent } from '@/dal/agents'
import { getAllOrgAgents, orgRowToAgent } from '@/dal/org-agents'
import { isHostedAgent } from '@/defaults/agents'
import { getOrCreateChatThread, updateChatThread } from '@/dal/chat-threads'
import { useConfigStore } from '@/api/config-store'
import { getOrgModels, orgRowToModel } from '@/dal/org-models'
import { getOrgPolicies } from '@/dal/org-policies'
import { orgResourcesQueryKey } from '@/org/org-resources-query-key'
import { isOrgModelId } from '@shared/org-model-id'
import { isBuiltInAgentIncluded } from '@/org/agent-policies'
import { markChatReady } from '@/lib/init-timing'
import { useMCP } from '@/lib/mcp-provider'
import { trackEvent } from '@/lib/posthog'
import { generateTitle, titleSourceText } from '@/lib/title-generator'
import { convertDbChatMessageToUIMessage } from '@/lib/utils'
import type {
  ChatMessage,
  Model,
  SaveMessagesFunction,
  SaveStreamingMessageFunction,
  ThunderboltUIMessage,
} from '@/types'
import type { Agent } from '@/types/acp'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { useNavigate } from 'react-router'
import { type ChatSession, useChatStore } from './chat-store'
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
  /** Mini App a brand-new chat starts from. Same lazy-write reasoning as
   *  `projectId`: the app is known when the panel opens, but nothing is
   *  persisted until the first message. */
  miniAppId?: string | null
  /**
   * Whether the first save should navigate to `/chats/<id>`.
   *
   * True for the chat route, where the URL must move off `/chats/new` so the
   * thread is linkable and survives reload.
   *
   * A host that supplies this takes over: nothing navigates, and recording the
   * new id is entirely its business. That is what the Mini App side panel needs
   * — navigating there would unmount the host page mid-send, taking the app, its
   * bridge, and the context the model was about to be asked about with it.
   *
   * One prop rather than a `navigateOnCreate` flag beside it: the two always
   * moved together, and the combination that made no sense (suppress the
   * navigation, supply no callback) silently created a real row that nothing
   * recorded.
   */
  onCreated?: (chatThreadId: string) => void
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
 * A saved empty reply is a turn that already failed. The session marks its retries
 * exhausted so it shows as failed rather than as a recovery still in progress.
 */
const endsWithEmptyReply = (messages: ThunderboltUIMessage[]): boolean => {
  const last = messages.at(-1)
  return last?.role === 'assistant' && !last.parts?.length
}

/**
 * The saved messages that follow the ones the session holds. Null while the chat is
 * busy, or once it no longer matches the start of the saved list, so nothing the user
 * did meanwhile is overwritten.
 */
const getSyncedTail = (session: ChatSession, saved: ChatMessage[]): ThunderboltUIMessage[] | null => {
  if (session.stopping || session.compactionStatus === 'compacting' || session.chatInstance.status !== 'ready') {
    return null
  }
  const current = session.chatInstance.messages
  if (saved.length <= current.length || current.some((message, index) => message.id !== saved[index].id)) {
    return null
  }
  return saved.slice(current.length).map(convertDbChatMessageToUIMessage) as ThunderboltUIMessage[]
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

export const useHydrateChatStore = ({
  id,
  isNew,
  projectId: newChatProjectId = null,
  miniAppId: newChatMiniAppId = null,
  onCreated,
  waitForSyncCatchUp = defaultWaitForSyncCatchUp,
}: UseHydrateChatStoreParams) => {
  const db = useDatabase()
  const httpClient = useHttpClient()
  const queryClient = useQueryClient()
  const getProxyFetch = useProxyFetchGetter()
  const navigate = useNavigate()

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
        // The hosted agent sends the chat to the backend unencrypted, so its threads
        // are never private chats, whatever the (unused) selected model is.
        isEncrypted: isHostedAgent(session.selectedAgent) ? 0 : undefined,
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
      if (onCreated) {
        // The host records the id its own way, and stays where it is.
        onCreated(id)
      } else {
        navigate(`/chats/${id}`, { relative: 'path' })
      }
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
   * A chat opened before its messages finished downloading read only part of them, and
   * the session keeps that copy. Append what has landed once the sync completes, then
   * stop showing the chat as waiting.
   */
  const appendMessagesSyncedAfterOpen = async (syncCatchUp: Promise<void>) => {
    await syncCatchUp
    const saved = await getChatMessages(db, id)
    const session = useChatStore.getState().sessions.get(id)
    if (!session) {
      return
    }
    const synced = getSyncedTail(session, saved)
    if (synced) {
      session.chatInstance.messages = [...session.chatInstance.messages, ...synced]
    }
    useChatStore.getState().updateSession(id, {
      awaitingSyncedMessages: false,
      retriesExhausted: session.retriesExhausted || (synced !== null && endsWithEmptyReply(synced)),
    })
  }

  /**
   * The org models to open the chat with, and its model read again when they had to be fetched. A chat
   * on an org model that opens before the org tables were ever filled (first boot after sign-in, or
   * after a 401 emptied them) waits for the signed-in user's org refresh, the same query the sync runs,
   * then reads again. A refresh that isn't running (signed out, Local mode) is not started.
   */
  const loadOrgModels = async (wantedId: string | null | undefined, readModel: () => Promise<Model>, model: Model) => {
    const rows = await getOrgModels(db)
    if (rows.length > 0 || !isOrgModelId(wantedId)) {
      return { orgModels: rows.map(orgRowToModel), threadModel: model }
    }
    await queryClient.refetchQueries({ queryKey: orgResourcesQueryKey, type: 'active' }, { cancelRefetch: false })
    const fetched = await getOrgModels(db)
    return { orgModels: fetched.map(orgRowToModel), threadModel: fetched.length > 0 ? await readModel() : model }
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

    // If the session already exists, set the current session id and update the mcp clients. Its models are the
    // live watch's (`useLiveChatModels`), which is mounted with this hook.
    if (sessions.has(id)) {
      setCurrentSessionId(id)
      // Store the provider's getter (not a snapshot) so each send reads the
      // current connected clients, including any swapped in by a reconnect.
      setGetMcpClients(getEnabledClients)
      setReconnectClient(reconnectClient)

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
    ] = await Promise.all([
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
    if (signal?.aborted) {
      return
    }

    const { orgModels, threadModel } = await loadOrgModels(
      isNew ? settings.selectedModel : defaultModel.id,
      () => (isNew ? getSelectedModel(db) : getDefaultModelForThread(db, id)),
      defaultModel,
    )
    if (signal?.aborted) {
      return
    }
    // After the last await. A live watch that has delivered is newer than the reads above, so its lists win, both
    // for the pick and for the store; until it has, this read is published, the org models before `createSession`
    // (a re-run without them would swap the pick).
    const { localModelsLoaded, localModels, orgModelsLoaded, orgModels: storedOrgModels } = useChatStore.getState()
    const currentModels = localModelsLoaded ? localModels : models
    const currentOrgModels = orgModelsLoaded ? storedOrgModels : orgModels
    if (!orgModelsLoaded) {
      useChatStore.getState().setOrgModels(orgModels)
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
    const discoveredDefaultAgent = chatThread
      ? undefined
      : agentDiscovery.status === 'done'
        ? (agentDiscovery.defaultAgent ?? undefined)
        : allAgents.find((agent) => agent.id === discoveredDefaultRowId)
    // A finished discovery's own list covers agents its write added after the read above.
    const knownAgents =
      agentDiscovery.status === 'done'
        ? [...allAgents, ...agentDiscovery.agents.filter((agent) => !allAgents.some(({ id }) => id === agent.id))]
        : allAgents
    const selectedAgent = resolveSessionAgent(knownAgents, {
      threadAgentId: chatThread?.agentId,
      lastUsedAgentId: settings.selectedAgent,
      hasModelPick: !!settings.selectedModel,
      discoveredDefaultAgent,
    })
    const selectedModel = resolveSessionModel(selectedAgent, chatThread, threadModel, [
      ...currentOrgModels,
      ...currentModels,
    ])

    // A persisted thread owns its project; a brand-new chat started from a
    // project carries it in the URL (`/chats/new?projectId=…`), which is the only
    // moment that intent exists — nothing has been written yet.
    const projectId = chatThread?.projectId ?? (isNew ? newChatProjectId : null)
    const miniAppId = chatThread?.miniAppId ?? (isNew ? newChatMiniAppId : null)

    // If chat doesn't exist and this isn't a new chat, redirect to 404
    if (!chatThread && !isNew) {
      navigate('/not-found', { replace: true })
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
      retryCount: 0,
      retriesExhausted: hydratedTrailingEmptyTurn,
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
    if (!localModelsLoaded) {
      setModels(models)
    }

    setIsReady(true)
    trackChatReadyOnce()
    maybePrewarmBuiltInAgent(selectedAgent, selectedModel)

    if (syncCatchUp) {
      void appendMessagesSyncedAfterOpen(syncCatchUp)
    }
  }

  return { hydrateChatStore, isReady, saveMessages, saveStreamingMessage }
}
