/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query'
import { useReducer, useState } from 'react'
import { validateAgentUrl } from '@/components/settings/agents/validate-agent-url'
import type {
  AdminOrgAgent,
  OrgAgentCategory,
  OrgAgentGrantTarget,
  OrgHaystackEndpoint,
  UpdateOrgAgentBody,
} from '@shared/org-agents'
import { AdminApiError } from '../../api/client'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { priceChange, type PriceFields, priceFieldsOf, samePrices } from '../org-models/org-model-pricing'
import { grantBodyTarget, grantTargetKey } from './use-grantable-groups'

/** Where the agent runs: its own ACP server, or a pipeline behind this backend. */
export type AgentSource = 'url' | 'haystack'

/** Config and grants, held together until Save, as one request saves them. */
export type AgentDraft = {
  name: string
  description: string
  category: OrgAgentCategory
  /** Fixed once the agent is saved. */
  source: AgentSource
  url: string
  haystack: OrgHaystackEndpoint
  prices: PriceFields
  /** Grant target keys: see `grantTargetKey`. */
  groupKeys: string[]
}

const emptyHaystack: OrgHaystackEndpoint = { connectionId: '', pipelineName: '', pipelineId: '', files: false }

/** The draft of a saved agent, or of a new one. */
export const agentDraft = (agent?: AdminOrgAgent): AgentDraft => ({
  name: agent?.name ?? '',
  description: agent?.description ?? '',
  category: agent?.category ?? 'sealed',
  source: agent?.url === null ? 'haystack' : 'url',
  url: agent?.url ?? '',
  haystack: agent?.haystack ?? emptyHaystack,
  prices: priceFieldsOf(agent?.prices ?? null),
  groupKeys: agent?.grants.map((grant) => grantTargetKey(grantBodyTarget(grant))) ?? [],
})

const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key) => b.includes(key))

/** The pipeline fields as they are sent, without surrounding spaces. */
const trimmedHaystack = (haystack: OrgHaystackEndpoint): OrgHaystackEndpoint => ({
  ...haystack,
  pipelineName: haystack.pipelineName.trim(),
  pipelineId: haystack.pipelineId.trim(),
})

/** Whether the draft pipeline matches the opened one. Only the draft is trimmed: the opened one came back from the server trimmed. */
const sameHaystack = (draft: OrgHaystackEndpoint, opened: OrgHaystackEndpoint) => {
  const trimmed = trimmedHaystack(draft)
  return (
    trimmed.connectionId === opened.connectionId &&
    trimmed.pipelineName === opened.pipelineName &&
    trimmed.pipelineId === opened.pipelineId &&
    trimmed.files === opened.files
  )
}

/** Whether `draft` differs from `opened`, ignoring surrounding spaces and the order of groups. */
export const isAgentDraftDirty = (draft: AgentDraft, opened: AgentDraft) =>
  draft.name.trim() !== opened.name ||
  draft.description.trim() !== opened.description ||
  draft.category !== opened.category ||
  draft.source !== opened.source ||
  draft.url.trim() !== opened.url ||
  !sameHaystack(draft.haystack, opened.haystack) ||
  !samePrices(draft.prices, opened.prices) ||
  !sameKeys(draft.groupKeys, opened.groupKeys)

const irohRefused = msg`Enter a wss:// URL. Organization agents can't use iroh.`

/** The client's check of an org agent URL: a `ws(s)://` URL, never iroh. The server has the last word. */
export const validateOrgAgentUrl = (url: string) => {
  const result = validateAgentUrl(url)
  return 'transport' in result && result.transport === 'iroh' ? { error: irohRefused } : result
}

/**
 * What this admin changed since the editor opened, as a PATCH body: a field they left alone is not
 * sent, and groups go as the ones they ticked and unticked, so the server leaves every other grant
 * alone and a save never undoes another admin's change.
 */
export const updateBody = (
  draft: AgentDraft,
  opened: AgentDraft,
  targets: Map<string, OrgAgentGrantTarget>,
): UpdateOrgAgentBody => {
  const toTargets = (keys: string[]) => keys.flatMap((key) => targets.get(key) ?? [])
  const added = toTargets(draft.groupKeys.filter((key) => !opened.groupKeys.includes(key)))
  const removed = toTargets(opened.groupKeys.filter((key) => !draft.groupKeys.includes(key)))
  const { prices } = priceChange(draft.prices, opened.prices)
  return {
    ...(draft.name.trim() !== opened.name && { name: draft.name.trim() }),
    ...(draft.description.trim() !== opened.description && { description: draft.description.trim() }),
    ...(draft.category !== opened.category && { category: draft.category }),
    ...(draft.url.trim() !== opened.url && { url: draft.url.trim() }),
    haystack: sameHaystack(draft.haystack, opened.haystack) ? undefined : trimmedHaystack(draft.haystack),
    ...(prices && { prices }),
    ...(added.length > 0 && { addedGroups: added }),
    ...(removed.length > 0 && { removedGroups: removed }),
  }
}

/** Refresh every agent read, and the group grants that list the agents. */
export const invalidateAgentReads = (queryClient: QueryClient) =>
  Promise.all(
    [adminQueryKeys.orgAgents.all, adminQueryKeys.orgGrants.all].map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  )

/** The draft, and the values the editor opened with (or last saved), which it diffs against. */
type EditorFields = {
  draft: AgentDraft
  opened: AgentDraft
  /** A group the agent was saved with, whose removal waits for a confirm. */
  pendingRemoval: string | null
}

type EditorAction =
  | { type: 'edited'; update: Partial<AgentDraft> }
  | { type: 'discarded' }
  | { type: 'removalRequested'; groupKey: string }
  | { type: 'removalCancelled' }
  | { type: 'saved'; agent: AdminOrgAgent }

const editorReducer = (state: EditorFields, action: EditorAction): EditorFields => {
  switch (action.type) {
    case 'edited':
      return { ...state, draft: { ...state.draft, ...action.update } }
    case 'discarded':
      return { ...state, draft: state.opened, pendingRemoval: null }
    case 'removalRequested':
      return { ...state, pendingRemoval: action.groupKey }
    case 'removalCancelled':
      return { ...state, pendingRemoval: null }
    case 'saved':
      return { draft: agentDraft(action.agent), opened: agentDraft(action.agent), pendingRemoval: null }
  }
}

const openEditor = (agent: AdminOrgAgent | undefined): EditorFields => ({
  draft: agentDraft(agent),
  opened: agentDraft(agent),
  pendingRemoval: null,
})

type UseAgentEditorStateOptions = {
  agent?: AdminOrgAgent
  page: ResourcePageState
  /** Each grant target the draft can hold, by key: the grantable groups and the agent's own grants. */
  targets: Map<string, OrgAgentGrantTarget>
  /** The pickable groups, to name the one a removal asks about. */
  groups: { id: string; label: string }[]
}

/**
 * The register or edit form of an org agent. It diffs the draft against the values it opened with,
 * not the live row, so another admin's save while it is open neither shows as an edit nor is undone
 * by this one. Save sends one request, and the server probes the agent when the URL is new; a failed
 * probe refuses the save and its error shows inline. The page learns about unsaved edits through
 * `page.patch`.
 */
export const useAgentEditorState = ({ agent, page, targets, groups }: UseAgentEditorStateOptions) => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [{ draft, opened, pendingRemoval }, dispatch] = useReducer(editorReducer, agent, openEditor)
  const [section, setSection] = useState<'details' | 'capabilities'>('details')
  const isDirty = isAgentDraftDirty(draft, opened)
  const url = draft.url.trim()
  const validation = validateOrgAgentUrl(url)
  const { prices, isInvalid: priceIsInvalid } = priceChange(draft.prices, opened.prices)
  const isHaystack = draft.source === 'haystack'
  // A pipeline needs a name of its own; a new URL agent can take the one its server reports.
  const isComplete = isHaystack
    ? [draft.name, draft.haystack.connectionId, draft.haystack.pipelineName, draft.haystack.pipelineId].every(
        (value) => value.trim() !== '',
      )
    : 'transport' in validation && !priceIsInvalid && (!agent || draft.name.trim() !== '')

  const patch = (update: Partial<AgentDraft>) => {
    dispatch({ type: 'edited', update })
    page.patch({ dirty: isAgentDraftDirty({ ...draft, ...update }, opened) })
  }

  /** Take a group picked in this edit off at once; one the agent was saved with asks first. */
  const removeGroup = (groupKey: string) => {
    if (opened.groupKeys.includes(groupKey)) {
      dispatch({ type: 'removalRequested', groupKey })
      return
    }
    patch({ groupKeys: draft.groupKeys.filter((key) => key !== groupKey) })
  }

  const confirmRemoval = () => {
    patch({ groupKeys: draft.groupKeys.filter((key) => key !== pendingRemoval) })
    dispatch({ type: 'removalCancelled' })
  }

  const pendingGroup = groups.find((group) => group.id === pendingRemoval)

  /** Put the saved agent in the list, so the form compares against it before the list refetches. */
  const cacheSaved = (result: AdminOrgAgent) =>
    queryClient.setQueryData<AdminOrgAgent[]>(adminQueryKeys.orgAgents.list(), (list) =>
      list?.some((item) => item.id === result.id)
        ? list.map((item) => (item.id === result.id ? result : item))
        : [...(list ?? []), result],
    )

  /** Reopen the form on `saved`, with nothing left unsaved. */
  const reopen = (saved: AdminOrgAgent) => {
    dispatch({ type: 'saved', agent: saved })
    page.patch({ dirty: false })
  }

  /**
   * Another admin changed the agent's URL meanwhile (409 `ORG_AGENT_CHANGED`): read it again, so the
   * form can reopen on their version and a retry can't silently replace their URL. The error stays
   * shown and says so. Resolves to their version, or undefined for any other error. It is a mutation
   * so its per-call callback is skipped once the editor unmounted during the refresh: the page's
   * dirty mark may by then belong to another panel.
   */
  const readAfterConflict = useMutation({
    mutationFn: async (error: unknown) => {
      if (!(error instanceof AdminApiError) || error.code !== 'ORG_AGENT_CHANGED' || !agent) {
        return undefined
      }
      await queryClient.refetchQueries({ queryKey: adminQueryKeys.orgAgents.list() })
      return queryClient
        .getQueryData<AdminOrgAgent[]>(adminQueryKeys.orgAgents.list())
        ?.find((item) => item.id === agent.id)
    },
  })

  const reopenOnConflict = (error: unknown) =>
    readAfterConflict.mutate(error, { onSuccess: (fresh) => fresh && reopen(fresh) })

  const save = useMutation({
    mutationFn: () => {
      const grants = draft.groupKeys.flatMap((key) => targets.get(key) ?? [])
      if (!agent && isHaystack) {
        return api.orgAgents.create({
          name: draft.name.trim(),
          description: draft.description.trim() || undefined,
          category: draft.category,
          grants,
          haystack: trimmedHaystack(draft.haystack),
        })
      }
      if (!agent) {
        return api.orgAgents.create({
          ...(draft.name.trim() && { name: draft.name.trim() }),
          ...(draft.description.trim() && { description: draft.description.trim() }),
          url,
          category: draft.category,
          grants,
          ...(prices && { prices }),
        })
      }
      return api.orgAgents.update(agent.id, updateBody(draft, opened, targets))
    },
    onSuccess: async (result) => {
      cacheSaved(result)
      await invalidateAgentReads(queryClient)
    },
  })

  /**
   * Save, then reopen the form and open a new agent's panel. These run as the call's own callbacks,
   * which TanStack skips once the editor unmounted: a registration still in flight when the admin
   * moved to another panel must not select its result over that panel or clear its unsaved mark.
   * A failure shows through `save.error`.
   */
  const submit = () =>
    save
      .mutateAsync(undefined, {
        onSuccess: (result) => {
          reopen(result)
          if (!agent) {
            page.select(result.id)
          }
        },
        onError: reopenOnConflict,
      })
      .catch(() => {})

  const setEnabled = useMutation({
    mutationFn: ({ agentId, enabled }: { agentId: string; enabled: boolean }) =>
      api.orgAgents.update(agentId, { enabled }),
    onSuccess: () => invalidateAgentReads(queryClient),
  })

  const probe = useMutation({
    mutationFn: (agentId: string) => api.orgAgents.probe(agentId),
    onSuccess: () => invalidateAgentReads(queryClient),
    onError: reopenOnConflict,
  })

  // The form stays locked until a conflict's refresh lands, so it can't replace edits made meanwhile.
  const isSaving = save.isPending || readAfterConflict.isPending

  return {
    draft,
    patch,
    removeGroup,
    /** The removal waiting for a confirm: which group loses access to the agent. */
    pendingRemoval: pendingGroup ? { person: pendingGroup.label, group: agent?.name ?? '' } : null,
    confirmRemoval,
    cancelRemoval: () => dispatch({ type: 'removalCancelled' }),
    isNew: !agent,
    isDirty,
    validation,
    priceIsInvalid,
    isHaystack,
    canSave: isComplete && (!agent || isDirty) && !isSaving,
    isSaving,
    save,
    submit,
    discard: () => {
      dispatch({ type: 'discarded' })
      page.patch({ dirty: false })
    },
    setEnabled,
    probe,
    section,
    setSection,
  }
}

export type AgentEditorState = ReturnType<typeof useAgentEditorState>
