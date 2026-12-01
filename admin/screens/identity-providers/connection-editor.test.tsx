/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { AdminConnectionDetail, AuditEvent, ScimGroup } from '@shared/admin-api'
import type { ConnectionOrgAgentGrant } from '@shared/org-agents'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { ConnectionEditor } from './connection-editor'

const detail: AdminConnectionDetail = {
  id: 'c1',
  name: 'Acme SCIM',
  status: 'active',
  matchClaim: 'sub',
  sso: null,
  scim: { scimConnectionId: 's1' },
  claimedDomains: [],
  createdAt: '2026-11-17T00:00:00.000Z',
  lockedFields: [],
  scimCredentials: [],
}

const group: ScimGroup = { id: 'grp-1', displayName: 'Engineering', externalId: 'ext-1', memberCount: 3, roles: [] }

const failure: AuditEvent = {
  id: 'e1',
  orgId: 'org',
  occurredAt: '2026-11-17T00:00:00.000Z',
  action: 'scim.request',
  outcome: 'failure',
  reason: 'invalidValue',
  actorType: 'scim_connection',
  actorId: 'c1',
  targetType: 'scim_user',
  targetId: null,
  connectionId: 'c1',
  credentialId: 'cred-1',
  requestId: null,
  reportSource: 'server',
  changes: null,
  metadata: { method: 'POST', resourceType: 'Users', status: 400, detail: 'externalId is required' },
  ipAddress: null,
  actorLabel: null,
  targetLabel: null,
  apiKeyLabel: null,
  userAgent: null,
}

const design: ScimGroup = { id: 'grp-2', displayName: 'Design', externalId: 'ext-2', memberCount: 1, roles: [] }

const reviewerGrant: ConnectionOrgAgentGrant = {
  grantId: 'grant-1',
  scimGroupId: 'grp-1',
  agent: { id: 'a1', name: 'Reviewer' },
}

const backend = ({ path }: FakeRequest): FakeReply => {
  if (path === 'admin/connections/c1') {
    return { body: detail }
  }
  if (path === 'admin/connections/c1/scim-groups') {
    return { body: { items: [group], nextCursor: null } }
  }
  if (path === 'admin/org-agents/grants') {
    return { body: { items: [reviewerGrant] } }
  }
  if (path === 'admin/role-mappings') {
    return { body: { items: [] } }
  }
  if (path === 'admin/audit-events') {
    return { body: { events: [failure], nextCursor: null } }
  }
  return {}
}

const page = { patch: () => {}, close: () => {} } as unknown as ResourcePageState

const renderEditor = (
  state: ResourcePageState = page,
  respond: (request: FakeRequest) => FakeReply | Promise<FakeReply> = backend,
) => {
  const harness = createAdminTestHarness(respond)
  render(<ConnectionEditor connectionId="c1" page={state} onRetireScim={() => {}} />, { wrapper: harness.wrapper })
  return harness
}

describe('ConnectionEditor', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('offers no rename and only Retire SCIM on a SCIM-only connection', async () => {
    renderEditor()
    await flush()
    expect(screen.getByRole('heading', { name: 'Acme SCIM' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Name')).toBeNull()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual(['Retire SCIM'])
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.getByRole('button', { name: 'Add OIDC sign-in' })).toBeInTheDocument()
  })

  it('maps each SCIM group by its id', async () => {
    const harness = renderEditor()
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Groups' }))
    await flush()

    const row = screen.getByRole('listitem', { name: 'Engineering' })
    expect(within(row).getByText('grp-1')).toBeInTheDocument()
    expect(within(row).getByText('3 members')).toBeInTheDocument()
    fireEvent.click(within(row).getByRole('switch', { name: 'Make members of Engineering admins' }))
    await flush()
    expect(harness.requests.find((request) => request.method === 'POST')?.body).toEqual({
      identityConnectionId: 'c1',
      scimGroupId: 'grp-1',
      role: 'admin',
    })
  })

  describe("SCIM groups' agents", () => {
    /** The backend with Engineering and Design, answering the agents read through `agents`. */
    const withAgents =
      (agents: () => FakeReply | Promise<FakeReply>, connection: AdminConnectionDetail = detail) =>
      async (request: FakeRequest): Promise<FakeReply> => {
        if (request.path === 'admin/connections/c1') {
          return { body: connection }
        }
        if (request.path === 'admin/connections/c1/scim-groups') {
          return { body: { items: [group, design], nextCursor: null } }
        }
        return request.path === 'admin/org-agents/grants' ? agents() : backend(request)
      }

    const openGroups = async (respond: (request: FakeRequest) => Promise<FakeReply>) => {
      const harness = renderEditor(page, respond)
      await flush()
      fireEvent.click(screen.getByRole('radio', { name: 'Groups' }))
      await flush()
      return harness
    }

    const agentReads = (harness: ReturnType<typeof createAdminTestHarness>) =>
      harness.requests.filter((request) => request.path === 'admin/org-agents/grants')

    it('lists each group’s agents from one read for the whole connection', async () => {
      const writerGrant = { grantId: 'grant-2', scimGroupId: 'grp-1', agent: { id: 'a2', name: 'Writer' } }
      const harness = await openGroups(withAgents(() => ({ body: { items: [reviewerGrant, writerGrant] } })))

      const engineering = screen.getByRole('listitem', { name: 'Engineering' })
      expect(within(engineering).getByRole('link', { name: 'Reviewer' })).toHaveAttribute('href', '/admin/agents')
      expect(within(engineering).getByRole('link', { name: 'Writer' })).toBeInTheDocument()
      expect(
        within(screen.getByRole('listitem', { name: 'Design' })).getByText('No agents shared with this group.'),
      ).toBeInTheDocument()
      expect(agentReads(harness)).toHaveLength(1)
      expect(Object.fromEntries(agentReads(harness)[0].search)).toEqual({ identityConnectionId: 'c1' })
    })

    it('shows a skeleton in each row, not the empty text, until the read answers', async () => {
      const held = Promise.withResolvers<FakeReply>()
      await openGroups(withAgents(() => held.promise))

      for (const name of ['Engineering', 'Design']) {
        expect(
          within(screen.getByRole('listitem', { name })).getByRole('status', { name: 'Loading' }),
        ).toBeInTheDocument()
      }
      expect(screen.queryByText('No agents shared with this group.')).not.toBeInTheDocument()
      held.resolve({ body: { items: [] } })
      await flush()
      expect(screen.getAllByText('No agents shared with this group.')).toHaveLength(2)
    })

    it('shows a failed read once, and leaves the agents out of the rows', async () => {
      await openGroups(withAgents(() => ({ status: 500, body: { code: 'INTERNAL' } })))

      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(screen.getByRole('listitem', { name: 'Engineering' })).toBeInTheDocument()
      expect(screen.queryByRole('status', { name: 'Loading' })).not.toBeInTheDocument()
      expect(screen.queryByText('Agents shared with this group')).not.toBeInTheDocument()
      expect(screen.queryByText('No agents shared with this group.')).not.toBeInTheDocument()
    })

    it('keeps each row’s agents when a refetch fails, and shows the failure once', async () => {
      let reply: FakeReply = { body: { items: [reviewerGrant] } }
      const harness = await openGroups(withAgents(() => reply))
      reply = { status: 500, body: { code: 'INTERNAL' } }
      await harness.queryClient.refetchQueries({ queryKey: adminQueryKeys.orgGrants.forConnection('c1') })
      await flush()

      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(
        within(screen.getByRole('listitem', { name: 'Engineering' })).getByRole('link', { name: 'Reviewer' }),
      ).toBeInTheDocument()
    })

    it('shows one alert when the groups and their agents both fail to load', async () => {
      await openGroups(async (request) =>
        request.path === 'admin/connections/c1/scim-groups' || request.path === 'admin/org-agents/grants'
          ? { status: 500, body: { code: 'INTERNAL' } }
          : backend(request),
      )

      expect(screen.getAllByRole('alert')).toHaveLength(1)
    })

    it('says no one gets the agents of a connection whose SCIM side is retired, while it has grants', async () => {
      const retired = { ...detail, status: 'scim_retired' as const }
      const note = 'SCIM provisioning is off, so no one gets the agents shared with these groups.'
      await openGroups(withAgents(() => ({ body: { items: [reviewerGrant] } }), retired))
      expect(screen.getByText(note)).toBeInTheDocument()
      expect(
        within(screen.getByRole('listitem', { name: 'Engineering' })).getByRole('link', { name: 'Reviewer' }),
      ).toBeInTheDocument()
      cleanup()

      await openGroups(withAgents(() => ({ body: { items: [] } }), retired))
      expect(screen.getAllByText('No agents shared with this group.')).toHaveLength(2)
      expect(screen.queryByText(note)).not.toBeInTheDocument()
      cleanup()

      // A grant on a group the provider has since deleted reaches no row.
      const orphan = { ...reviewerGrant, scimGroupId: 'grp-deleted' }
      await openGroups(withAgents(() => ({ body: { items: [orphan] } }), retired))
      expect(screen.getAllByText('No agents shared with this group.')).toHaveLength(2)
      expect(screen.queryByText(note)).not.toBeInTheDocument()
    })

    it('says nothing of provisioning on an active connection', async () => {
      await openGroups(withAgents(() => ({ body: { items: [reviewerGrant] } })))
      expect(
        within(screen.getByRole('listitem', { name: 'Engineering' })).getByRole('link', { name: 'Reviewer' }),
      ).toBeInTheDocument()
      expect(screen.queryByText(/SCIM provisioning is off/)).not.toBeInTheDocument()
    })
  })

  it('lists rejected SCIM requests and links to them in the audit log', async () => {
    const harness = renderEditor()
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: 'Sync errors' }))
    await flush()

    const query = harness.requests.find((request) => request.path === 'admin/audit-events')?.search
    expect(Object.fromEntries(query ?? [])).toEqual({ action: 'scim.request', outcome: 'failure', connectionId: 'c1' })
    expect(screen.getByText('POST Users → 400')).toBeInTheDocument()
    expect(screen.getByText('externalId is required')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'See all in the audit log' })).toHaveAttribute(
      'href',
      '/admin/audit-log?action=scim.request&outcome=failure&connectionId=c1',
    )
  })

  it('asks before a tab change drops unsaved work, such as a token not yet copied', async () => {
    const patches: unknown[] = []
    renderEditor({ ...page, dirty: true, patch: (update: unknown) => patches.push(update) } as ResourcePageState)
    await flush()

    fireEvent.click(screen.getByRole('radio', { name: 'Groups' }))
    await flush()
    expect(screen.getByText('Leave without saving?')).toBeInTheDocument()
    expect(screen.getByText('Add OIDC sign-in')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await flush()
    expect(patches).toContainEqual({ dirty: false })
    expect(screen.getByRole('listitem', { name: 'Engineering' })).toBeInTheDocument()
  })
})
