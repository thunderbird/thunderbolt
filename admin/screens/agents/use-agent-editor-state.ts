/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query'
import { useReducer, useState } from 'react'
import { validateAgentUrl } from '@/components/settings/agents/validate-agent-url'
import type { AdminOrgAgent, OrgAgentCategory, OrgAgentGrantTarget, UpdateOrgAgentBody } from '@shared/org-agents'
import { AdminApiError } from '../../api/client'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { agentPriceChange, type PriceFields, priceFieldsOf, samePrices } from '../org-models/org-model-pricing'
import { grantBodyTarget, grantTargetKey } from './use-grantable-groups'

/** Config and grants, held together until Save, as one request saves them. */
export type AgentDraft = {
  name: string
  description: string
  category: OrgAgentCategory
  url: string
  /** Typed prices; the cache read stays empty, as agents have none. */
  prices: PriceFields
  /** Grant target keys: see `grantTargetKey`. */
  groupKeys: string[]
}

/** The draft of a saved agent, or of a new one. */
export const agentDraft = (agent?: AdminOrgAgent): AgentDraft => ({
  name: agent?.name ?? '',
  description: agent?.description ?? '',
  category: agent?.category ?? 'sealed',
  url: agent?.url ?? '',
  prices: priceFieldsOf(agent?.prices ?? null),
  groupKeys: agent?.grants.map((grant) => grantTargetKey(grantBodyTarget(grant))) ?? [],
})

const sameKeys = (a: string[], b: string[]) => a.length === b.length && a.every((key) => b.includes(key))

/** Whether `draft` differs from `opened`, ignoring surrounding spaces and the order of groups. */
export const isAgentDraftDirty = (draft: AgentDraft, opened: AgentDraft) =>
  draft.name.trim() !== opened.name ||
  draft.description.trim() !== opened.description ||
  draft.category !== opened.category ||
  draft.url.trim() !== opened.url ||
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
  const { prices } = agentPriceChange(draft.prices, opened.prices)
  return {
    ...(draft.name.trim() !== opened.name && { name: draft.name.trim() }),
    ...(draft.description.trim() !== opened.description && { description: draft.description.trim() }),
    ...(draft.category !== opened.category && { category: draft.category }),
    ...(draft.url.trim() !== opened.url && { url: draft.url.trim() }),
    ...(prices && { prices }),
    ...(added.length > 0 && { addedGroups: added }),
    ...(removed.length > 0 && { removedGroups: removed }),
  }
}

/** Refresh every agent read, and the group and member grant reads beside them. */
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
  const { prices, isInvalid: priceIsInvalid } = agentPriceChange(draft.prices, opened.prices)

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

  /** Show the saved agent in the list cache at once, then refetch. Runs however the save ends up. */
  const cacheSaved = (result: AdminOrgAgent) => {
    queryClient.setQueryData<AdminOrgAgent[]>(adminQueryKeys.orgAgents.list(), (list) =>
      list?.some((item) => item.id === result.id)
        ? list.map((item) => (item.id === result.id ? result : item))
        : [...(list ?? []), result],
    )
    return invalidateAgentReads(queryClient)
  }

  /** Reopen the form on `saved`, so it compares against it. */
  const reopen = (saved: AdminOrgAgent) => {
    dispatch({ type: 'saved', agent: saved })
    page.patch({ dirty: false })
  }

  /**
   * Another admin changed the agent's URL meanwhile (409 `ORG_AGENT_CHANGED`): read it again and
   * reopen the form on their version, so a retry can't silently replace their URL. The error stays
   * shown and says so.
   */
  const isConflict = (error: Error) => error instanceof AdminApiError && error.code === 'ORG_AGENT_CHANGED'

  /** The re-read of a conflict: the cache is updated whether or not this editor is still there. */
  const refetchOnConflict = async (error: Error) => {
    if (isConflict(error) && agent) {
      await queryClient.refetchQueries({ queryKey: adminQueryKeys.orgAgents.list() })
    }
  }

  /** Reopen on the re-read agent, synchronously, so it can't land after the admin moved on. */
  const reopenFromCache = (error: Error) => {
    const fresh =
      isConflict(error) && agent
        ? queryClient
            .getQueryData<AdminOrgAgent[]>(adminQueryKeys.orgAgents.list())
            ?.find((item) => item.id === agent.id)
        : undefined
    if (fresh) {
      reopen(fresh)
    }
  }

  const reopenOnConflict = async (error: Error) => {
    await refetchOnConflict(error)
    reopenFromCache(error)
  }

  const save = useMutation({
    mutationFn: () => {
      if (!agent) {
        return api.orgAgents.create({
          ...(draft.name.trim() && { name: draft.name.trim() }),
          ...(draft.description.trim() && { description: draft.description.trim() }),
          url,
          category: draft.category,
          grants: draft.groupKeys.flatMap((key) => targets.get(key) ?? []),
          ...(prices && { prices }),
        })
      }
      return api.orgAgents.update(agent.id, updateBody(draft, opened, targets))
    },
    onSuccess: cacheSaved,
    onError: refetchOnConflict,
  })

  /**
   * Save. The form reset, the selection and the page's dirty flag follow only while this editor is
   * still mounted: a save that lands after the admin moved to another agent must not clear that
   * agent's unsaved edits. The list cache is updated either way, by the mutation itself.
   */
  const submit = () =>
    save.mutate(undefined, {
      onSuccess: (result) => {
        reopen(result)
        if (!agent) {
          page.select(result.id)
        }
      },
      onError: reopenFromCache,
    })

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
    /** A saved agent needs a name; a new one may leave it to the agent's own. */
    priceIsInvalid,
    canSave:
      'transport' in validation &&
      !priceIsInvalid &&
      (!agent || (isDirty && draft.name.trim() !== '')) &&
      !save.isPending,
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
