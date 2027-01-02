/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { useQuery } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import type { AdminOrgAgent, OrgAgentGrantTarget } from '@shared/org-agents'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { useResourcePageState } from '../../components/use-resource-page-state'
import { agentBackend, makeHaystackAgent, makeOrgAgent } from './agent-fixtures'
import { useAgentEditorState, validateOrgAgentUrl } from './use-agent-editor-state'

const targets = new Map<string, OrgAgentGrantTarget>([
  ['local:g1', { localGroupId: 'g1' }],
  ['local:g2', { localGroupId: 'g2' }],
  ['scim:conn-1:scim-1', { identityConnectionId: 'conn-1', scimGroupId: 'scim-1' }],
])

const groups = [
  { id: 'local:g1', label: 'Ops' },
  { id: 'local:g2', label: 'Sales' },
]

/** The editor of `agent`, read from the agents list as the page reads it, so a save's answer reaches it. */
const renderEditor = (agent?: AdminOrgAgent) => {
  const harness = createAdminTestHarness(agentBackend({ agents: agent ? [agent] : [] }))
  harness.queryClient.setQueryData(adminQueryKeys.orgAgents.list(), agent ? [agent] : [])
  const rendered = renderHook(
    () => {
      const page = useResourcePageState()
      const list = useQuery<AdminOrgAgent[]>({ queryKey: adminQueryKeys.orgAgents.list(), enabled: false })
      const current = agent && list.data?.find((item) => item.id === agent.id)
      return { page, editor: useAgentEditorState({ agent: current, page, targets, groups }) }
    },
    { wrapper: harness.wrapper },
  )
  return { harness, ...rendered }
}

const saves = (requests: FakeRequest[]) => requests.filter((request) => request.method !== 'GET')

/** Press Save and let the answer, and the refetch after it, land. */
const submit = async (editor: { submit: () => void }) => {
  await act(async () => editor.submit())
  await flush()
}

describe('useAgentEditorState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  it('tells the page about unsaved edits, and discard brings the saved values back', () => {
    const { result } = renderEditor(makeOrgAgent())
    expect(result.current.editor.isDirty).toBe(false)

    act(() => result.current.editor.patch({ name: 'Renamed' }))
    expect(result.current.editor.isDirty).toBe(true)
    expect(result.current.page.dirty).toBe(true)

    act(() => result.current.editor.patch({ name: 'Coder  ' }))
    expect(result.current.page.dirty).toBe(false)

    act(() => result.current.editor.patch({ groupKeys: [] }))
    expect(result.current.page.dirty).toBe(true)
    act(() => result.current.editor.discard())
    expect(result.current.editor.draft.groupKeys).toEqual(['local:g1'])
    expect(result.current.page.dirty).toBe(false)
  })

  describe('removing a group', () => {
    it('asks first for a group the agent was saved with, and keeps it on cancel', () => {
      const { result } = renderEditor(makeOrgAgent())
      act(() => result.current.editor.removeGroup('local:g1'))
      expect(result.current.editor.pendingRemoval).toEqual({ person: 'Ops', group: 'Coder' })
      expect(result.current.editor.draft.groupKeys).toEqual(['local:g1'])

      act(() => result.current.editor.cancelRemoval())
      expect(result.current.editor.pendingRemoval).toBeNull()
      expect(result.current.editor.draft.groupKeys).toEqual(['local:g1'])
      expect(result.current.page.dirty).toBe(false)
    })

    it('removes it on confirm and tells the page about the unsaved edit', () => {
      const { result } = renderEditor(makeOrgAgent())
      act(() => result.current.editor.removeGroup('local:g1'))
      act(() => result.current.editor.confirmRemoval())

      expect(result.current.editor.pendingRemoval).toBeNull()
      expect(result.current.editor.draft.groupKeys).toEqual([])
      expect(result.current.page.dirty).toBe(true)
    })

    it('removes a group picked in this edit at once, without asking', () => {
      const { result } = renderEditor(makeOrgAgent())
      act(() => result.current.editor.patch({ groupKeys: ['local:g1', 'local:g2'] }))
      act(() => result.current.editor.removeGroup('local:g2'))

      expect(result.current.editor.pendingRemoval).toBeNull()
      expect(result.current.editor.draft.groupKeys).toEqual(['local:g1'])
      expect(result.current.page.dirty).toBe(false)
    })
  })

  it('refuses an iroh target and a non-WebSocket URL on the client', () => {
    expect(validateOrgAgentUrl('wss://agent.example.com')).toEqual({ transport: 'websocket' })
    expect('error' in validateOrgAgentUrl('https://agent.example.com')).toBe(true)
    const ticket = `endpoint${'a'.repeat(60)}`
    expect(validateOrgAgentUrl(ticket)).toMatchObject({ error: expect.anything() })

    const { result } = renderEditor()
    act(() => result.current.editor.patch({ url: 'not a url' }))
    expect(result.current.editor.canSave).toBe(false)
    act(() => result.current.editor.patch({ url: 'wss://agent.example.com' }))
    expect(result.current.editor.canSave).toBe(true)
  })

  it('registers with the picked groups as targets, leaving a blank name to the agent', async () => {
    const { harness, result } = renderEditor()
    act(() =>
      result.current.editor.patch({ url: ' wss://agent.example.com ', groupKeys: ['local:g2', 'scim:conn-1:scim-1'] }),
    )
    await act(() => result.current.editor.submit())
    await flush()

    expect(saves(harness.requests)).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: 'admin/org-agents',
        body: {
          url: 'wss://agent.example.com',
          category: 'sealed',
          grants: [{ localGroupId: 'g2' }, { identityConnectionId: 'conn-1', scimGroupId: 'scim-1' }],
        },
      }),
    ])
    expect(result.current.page.selectedId).toBe('agent-new')
  })

  it('leaves the page alone when the editor closed before the registration was answered', async () => {
    const reply = Promise.withResolvers<{ body: AdminOrgAgent }>()
    const select = mock(() => {})
    const patch = mock(() => {})
    const backend = agentBackend({ agents: [] })
    const harness = createAdminTestHarness((request) =>
      request.method === 'POST' && request.path === 'admin/org-agents' ? reply.promise : backend(request),
    )
    const { result, unmount } = renderHook(
      () => {
        const page = useResourcePageState()
        return useAgentEditorState({ page: { ...page, select, patch }, targets, groups })
      },
      { wrapper: harness.wrapper },
    )
    act(() => result.current.patch({ url: 'wss://agent.example.com' }))
    patch.mockClear()
    const saving = result.current.submit()
    unmount()
    reply.resolve({ body: makeOrgAgent({ id: 'agent-new' }) })
    await saving
    await flush()

    expect(select).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
  })

  it('saves only what changed, sending groups only when they changed', async () => {
    const { harness, result } = renderEditor(makeOrgAgent())
    act(() => result.current.editor.patch({ category: 'extensible' }))
    await act(() => result.current.editor.submit())
    act(() => result.current.editor.patch({ groupKeys: ['local:g1', 'local:g2'] }))
    await act(() => result.current.editor.submit())
    await flush()

    expect(saves(harness.requests).map((request) => request.body)).toEqual([
      { category: 'extensible' },
      { addedGroups: [{ localGroupId: 'g2' }] },
    ])
  })

  describe('prices', () => {
    const typed = (input: string, output: string) => ({ input, output, cacheRead: '' })

    it('registers with both prices, and without a prices key when both are empty', async () => {
      const priced = renderEditor()
      act(() => priced.result.current.editor.patch({ url: 'wss://agent.example.com', prices: typed('1.5', '6') }))
      await submit(priced.result.current.editor)
      await flush()
      expect(saves(priced.harness.requests)[0].body).toMatchObject({ prices: { input: 1.5, output: 6 } })

      const free = renderEditor()
      act(() => free.result.current.editor.patch({ url: 'wss://agent.example.com' }))
      await submit(free.result.current.editor)
      await flush()
      expect(saves(free.harness.requests)[0].body).not.toHaveProperty('prices')
    })

    it('opens with the stored prices and clears a cache read price on its own', async () => {
      const { harness, result } = renderEditor(makeOrgAgent({ prices: { input: 2, output: 8, cacheRead: 0.25 } }))
      expect(result.current.editor.draft.prices).toEqual({ input: '2', output: '8', cacheRead: '0.25' })
      expect(result.current.editor.isDirty).toBe(false)

      act(() => result.current.editor.patch({ prices: typed('2', '8') }))
      expect(result.current.editor.isDirty).toBe(true)
      expect(result.current.page.dirty).toBe(true)
      expect(result.current.editor.canSave).toBe(true)
      await submit(result.current.editor)
      await flush()

      expect(saves(harness.requests).map((request) => request.body)).toEqual([
        { prices: { input: 2, output: 8, cacheRead: null } },
      ])
      expect(result.current.editor.isDirty).toBe(false)
    })

    it("does not count 2 retyped as 2.00 as a change, so another admin's newer price is not overwritten", async () => {
      const { harness, result } = renderEditor(makeOrgAgent({ prices: { input: 2, output: 8, cacheRead: null } }))
      act(() => result.current.editor.patch({ prices: typed('2.00', '8') }))
      expect(result.current.editor.isDirty).toBe(false)
      expect(result.current.page.dirty).toBe(false)
      expect(result.current.editor.canSave).toBe(false)

      // Saved with a rename, the retyped price stays out of the body.
      act(() => result.current.editor.patch({ name: 'Renamed' }))
      expect(result.current.editor.isDirty).toBe(true)
      await submit(result.current.editor)
      await flush()
      expect(saves(harness.requests).map((request) => request.body)).toEqual([{ name: 'Renamed' }])
    })

    it('lets an agent with no price be saved with the fields left empty', () => {
      const { result } = renderEditor(makeOrgAgent())
      act(() => result.current.editor.patch({ name: 'Renamed' }))
      expect(result.current.editor.priceIsInvalid).toBe(false)
      expect(result.current.editor.canSave).toBe(true)
    })

    it.each([
      ['a negative value', typed('-1', '5')],
      ['a non-numeric value', typed('abc', '5')],
      ['a decimal comma', typed('1,5', '5')],
      ['a half-typed exponent', typed('1e', '5')],
      ['a value over the maximum', typed('1000000.01', '5')],
      ['a positive value the ledger would store as free', typed('0.0004', '5')],
      ['a value with more than 3 decimals', typed('2.0004', '5')],
      ['only the input filled', typed('1', '')],
      ['only the output filled', typed('', '1')],
    ])('blocks the save for %s', (_name, prices) => {
      const { result } = renderEditor(makeOrgAgent())
      act(() => result.current.editor.patch({ prices }))
      expect(result.current.editor.priceIsInvalid).toBe(true)
      expect(result.current.editor.canSave).toBe(false)

      const created = renderEditor()
      act(() => created.result.current.editor.patch({ url: 'wss://agent.example.com', prices }))
      expect(created.result.current.editor.priceIsInvalid).toBe(true)
      expect(created.result.current.editor.canSave).toBe(false)
    })

    it('blocks emptying both fields of an agent that has a price; 0 is the way to zero it', async () => {
      const { harness, result } = renderEditor(makeOrgAgent({ prices: { input: 2, output: 8, cacheRead: null } }))
      act(() => result.current.editor.patch({ prices: typed('', '') }))
      expect(result.current.editor.priceIsInvalid).toBe(true)
      expect(result.current.editor.canSave).toBe(false)

      act(() => result.current.editor.patch({ prices: typed('0', '0') }))
      expect(result.current.editor.canSave).toBe(true)
      await submit(result.current.editor)
      await flush()
      expect(saves(harness.requests).map((request) => request.body)).toEqual([
        { prices: { input: 0, output: 0, cacheRead: null } },
      ])
    })
  })

  describe('a Haystack pipeline', () => {
    it('registers with a name, the connection and the pipeline, and no URL or prices', async () => {
      const { harness, result } = renderEditor()
      act(() => result.current.editor.patch({ source: 'haystack', name: ' HR Docs ' }))
      expect(result.current.editor.canSave).toBe(false)
      act(() =>
        result.current.editor.patch({
          haystack: { connectionId: 'conn-haystack', pipelineName: ' hr-rag ', pipelineId: 'p-1', files: true },
          groupKeys: ['local:g1'],
        }),
      )
      expect(result.current.editor.canSave).toBe(true)
      await submit(result.current.editor)

      expect(saves(harness.requests).map((request) => request.body)).toEqual([
        {
          name: 'HR Docs',
          category: 'sealed',
          grants: [{ localGroupId: 'g1' }],
          haystack: { connectionId: 'conn-haystack', pipelineName: 'hr-rag', pipelineId: 'p-1', files: true },
        },
      ])
    })

    it('opens a saved pipeline on its fields and sends the pipeline as one object when it changes', async () => {
      const { harness, result } = renderEditor(makeHaystackAgent())
      expect(result.current.editor.isHaystack).toBe(true)
      expect(result.current.editor.draft.haystack.connectionId).toBe('conn-haystack')
      expect(result.current.editor.isDirty).toBe(false)

      act(() => result.current.editor.patch({ haystack: { ...result.current.editor.draft.haystack, files: false } }))
      expect(result.current.editor.canSave).toBe(true)
      await submit(result.current.editor)

      expect(saves(harness.requests).map((request) => request.body)).toEqual([
        { haystack: { connectionId: 'conn-haystack', pipelineName: 'hr-rag', pipelineId: 'p-1', files: false } },
      ])
    })

    it('cannot save without a pipeline ID', () => {
      const { result } = renderEditor(makeHaystackAgent())
      act(() => result.current.editor.patch({ haystack: { ...result.current.editor.draft.haystack, pipelineId: ' ' } }))
      expect(result.current.editor.canSave).toBe(false)
    })
  })

  it('needs a name to save a saved agent', () => {
    const { result } = renderEditor(makeOrgAgent())
    act(() => result.current.editor.patch({ name: '   ' }))
    expect(result.current.editor.canSave).toBe(false)
  })

  it("keeps this admin's edit through another admin's save, and sends only their own changes", async () => {
    const { harness, result } = renderEditor(makeOrgAgent())
    act(() => result.current.editor.patch({ category: 'extensible' }))
    // Another admin renames the agent and grants it a second group; the list refetches.
    act(() =>
      harness.queryClient.setQueryData(adminQueryKeys.orgAgents.list(), [
        makeOrgAgent({
          name: 'Renamed elsewhere',
          grants: [
            { id: 'grant-1', target: { kind: 'local_group', groupId: 'g1', name: 'Ops' } },
            { id: 'grant-2', target: { kind: 'local_group', groupId: 'g2', name: 'Sales' } },
          ],
        }),
      ]),
    )
    expect(result.current.editor.draft.category).toBe('extensible')
    expect(result.current.editor.isDirty).toBe(true)
    expect(result.current.page.dirty).toBe(true)

    act(() => result.current.editor.patch({ groupKeys: [] }))
    await act(() => result.current.editor.submit())
    await flush()

    // Only the category and the removal of g1 are this admin's; the rename and g2 are left alone.
    expect(saves(harness.requests).map((request) => request.body)).toEqual([
      { category: 'extensible', removedGroups: [{ localGroupId: 'g1' }] },
    ])
  })

  it("never revokes a grant another admin added when this tab hasn't seen it", async () => {
    // Another admin added g2 on the server; this tab's list never refetched, so it still shows g1 only.
    const { harness, result } = renderEditor(makeOrgAgent())
    act(() => result.current.editor.patch({ groupKeys: ['local:g1', 'scim:conn-1:scim-1'] }))
    await act(() => result.current.editor.submit())
    await flush()

    expect(saves(harness.requests).map((request) => request.body)).toEqual([
      { addedGroups: [{ identityConnectionId: 'conn-1', scimGroupId: 'scim-1' }] },
    ])
  })

  it("reopens on the other admin's version when the URL changed meanwhile", async () => {
    const other = makeOrgAgent({ url: 'wss://elsewhere.example.com/acp' })
    const backend = agentBackend({
      agents: [makeOrgAgent()],
      saveReply: { status: 409, body: { code: 'ORG_AGENT_CHANGED' } },
    })
    const harness = createAdminTestHarness((request) =>
      request.method === 'GET' && request.path === 'admin/org-agents' ? { body: { items: [other] } } : backend(request),
    )
    harness.queryClient.setQueryData(adminQueryKeys.orgAgents.list(), [makeOrgAgent()])
    const { result } = renderHook(
      () => {
        const page = useResourcePageState()
        const list = useQuery<AdminOrgAgent[]>({
          queryKey: adminQueryKeys.orgAgents.list(),
          queryFn: async () => [other],
          staleTime: Infinity,
        })
        const current = list.data?.find((item) => item.id === 'agent-1')
        return { page, editor: useAgentEditorState({ agent: current, page, targets, groups }) }
      },
      { wrapper: harness.wrapper },
    )
    act(() => result.current.editor.patch({ url: 'wss://mine.example.com/acp' }))
    await act(async () => {
      await result.current.editor.submit()
    })
    await flush()

    expect(result.current.editor.draft.url).toBe('wss://elsewhere.example.com/acp')
    expect(result.current.editor.isDirty).toBe(false)
    expect(result.current.editor.save.error).toMatchObject({ code: 'ORG_AGENT_CHANGED' })
  })

  it('keeps the form locked until the conflict refresh lands, so no edit made meanwhile is replaced', async () => {
    const refresh = Promise.withResolvers<AdminOrgAgent[]>()
    const harness = createAdminTestHarness(
      agentBackend({ agents: [makeOrgAgent()], saveReply: { status: 409, body: { code: 'ORG_AGENT_CHANGED' } } }),
    )
    let reads = 0
    const { result } = renderHook(
      () => {
        const page = useResourcePageState()
        const list = useQuery<AdminOrgAgent[]>({
          queryKey: adminQueryKeys.orgAgents.list(),
          queryFn: () => (reads++ === 0 ? Promise.resolve([makeOrgAgent()]) : refresh.promise),
          staleTime: Infinity,
        })
        const current = list.data?.find((item) => item.id === 'agent-1')
        return useAgentEditorState({ agent: current, page, targets, groups })
      },
      { wrapper: harness.wrapper },
    )
    await flush()
    act(() => result.current.patch({ url: 'wss://mine.example.com/acp' }))
    const saving = result.current.submit()
    await flush()

    expect(result.current.save.isPending).toBe(false)
    expect(result.current.isSaving).toBe(true)
    expect(result.current.canSave).toBe(false)

    refresh.resolve([makeOrgAgent({ url: 'wss://elsewhere.example.com/acp' })])
    await act(async () => {
      await saving
    })
    await flush()

    expect(result.current.isSaving).toBe(false)
    expect(result.current.draft.url).toBe('wss://elsewhere.example.com/acp')
  })

  it("leaves another panel's unsaved mark alone when the editor closed while the conflict refresh ran", async () => {
    const refresh = Promise.withResolvers<AdminOrgAgent[]>()
    const patch = mock(() => {})
    const harness = createAdminTestHarness(
      agentBackend({ agents: [makeOrgAgent()], saveReply: { status: 409, body: { code: 'ORG_AGENT_CHANGED' } } }),
    )
    let reads = 0
    const { result, unmount } = renderHook(
      () => {
        const page = useResourcePageState()
        const list = useQuery<AdminOrgAgent[]>({
          queryKey: adminQueryKeys.orgAgents.list(),
          queryFn: () => (reads++ === 0 ? Promise.resolve([makeOrgAgent()]) : refresh.promise),
          staleTime: Infinity,
        })
        const current = list.data?.find((item) => item.id === 'agent-1')
        return useAgentEditorState({ agent: current, page: { ...page, patch }, targets, groups })
      },
      { wrapper: harness.wrapper },
    )
    await flush()
    act(() => result.current.patch({ url: 'wss://mine.example.com/acp' }))
    const saving = result.current.submit()
    await flush()
    // The admin discards this draft and opens another agent, whose edits set the page's dirty mark.
    unmount()
    patch.mockClear()
    refresh.resolve([makeOrgAgent({ url: 'wss://elsewhere.example.com/acp' })])
    await saving
    await flush()

    expect(patch).not.toHaveBeenCalled()
  })
})
