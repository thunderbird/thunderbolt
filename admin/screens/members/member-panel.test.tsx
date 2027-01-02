/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { DetailPanelSurface } from '@/components/detail-panel'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { AdminConnection, AdminMember, UsageMemberRow } from '@shared/admin-api'
import type { GroupOrgAgentGrant, MemberOrgAgentAccess } from '@shared/org-agents'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { localSource, makeMember, makeScimMember, okta } from './member-fixtures'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { memberActions } from './member-actions'
import { MemberPanel } from './member-panel'

const connection = (status: AdminConnection['status']): AdminConnection => ({
  id: okta.id,
  name: okta.name,
  status,
  matchClaim: 'email',
  sso: null,
  scim: { scimConnectionId: 'scim-1' },
  claimedDomains: [],
  createdAt: '2026-11-01T00:00:00.000Z',
})

const reviewerAccess: MemberOrgAgentAccess = {
  agent: { id: 'a1', name: 'Reviewer', origin: 'admin' },
  sources: [{ kind: 'local_group', groupId: 'g1', name: 'Ops' }],
}

/** Design's one agent grant. */
const designerGrant: GroupOrgAgentGrant = { grantId: 'grant-2', agent: { id: 'a2', name: 'Designer' } }

/**
 * A backend holding `member`, granting them the agent Reviewer through Ops, and Designer to Design, answering every change
 * with `changeReply` (the member by default). A successful change's member is what later reads
 * return.
 */
const synced = {
  id: 'scim-g1',
  name: 'Engineering',
  source: { kind: 'scim' as const, connection: { id: 'conn-1', name: 'Northwind', vendor: 'keycloak' as const } },
}

/**
 * Ada has spent $160 this month against the $200 limit her group gives her, $15.40 of the $15 she may spend in 5
 * hours and $30.75 of $75 in 7 days.
 */
const usageRow: UsageMemberRow = {
  member: { id: 'user-1', name: 'Ada Lovelace', email: 'ada@example.com' },
  turns: 4,
  inputTokens: 100,
  outputTokens: 50,
  costNanoUsd: '0',
  monthToDateNanoUsd: '160000000000',
  limit: { memberCents: null, group: { groupId: 'g1', name: 'Engineering', cents: 20000 } },
  fiveHour: { spentNanoUsd: '15400000000', limitCents: 1500 },
  sevenDay: { spentNanoUsd: '30750000000', limitCents: 7500 },
}

const backend = (
  member: AdminMember,
  changeReply?: FakeReply,
  connections = [connection('active')],
  usage: UsageMemberRow = usageRow,
) => {
  let current = member
  return ({ method, path, search }: FakeRequest): FakeReply => {
    if (path === 'admin/connections') {
      return { body: { items: connections } }
    }
    if (path === 'admin/usage-limits' || path === 'admin/usage-resets') {
      return { status: 204 }
    }
    if (path === 'admin/usage-members') {
      return { body: { members: [usage], nextCursor: null } }
    }
    if (path === 'admin/groups') {
      return { body: { items: [{ id: 'g2', name: 'Design', source: localSource }], nextCursor: null } }
    }
    if (method === 'POST' && path.startsWith('admin/groups/')) {
      return { status: 204 }
    }
    if (path.startsWith('admin/org-agents/member-access/')) {
      return { body: { items: [reviewerAccess] } }
    }
    if (path === 'admin/org-agents/grants') {
      return { body: { items: search.get('localGroupId') === 'g2' ? [designerGrant] : [] } }
    }
    if (method === 'GET') {
      return { body: current }
    }
    const reply = changeReply ?? { body: current }
    if ((reply.status ?? 200) < 300) {
      const { warning: _warning, ...updated } = reply.body as AdminMember & { warning?: string }
      current = updated
    }
    return reply
  }
}

const renderPanel = (
  harness: ReturnType<typeof createAdminTestHarness>,
  { userId = 'user-1', isEditing = false }: { userId?: string; isEditing?: boolean } = {},
) => {
  const handlers = { edit: mock(), patch: mock(), onBlock: mock(), onUnblock: mock(), onSaved: mock() }
  // The page's actions, wired to mocks: the panel's ⋯ menu offers exactly these.
  const page: ResourcePageState = {
    edit: handlers.edit,
    patch: handlers.patch,
    selectedId: userId,
    isEditing,
    dirty: false,
    pendingSelection: null,
    removeId: null,
    isCreating: false,
    leaveBlocker: { state: 'unblocked', location: undefined, proceed: undefined, reset: undefined },
    select: mock(),
    requestSelect: mock(),
    close: mock(),
    cancelEdit: mock(),
  }
  render(
    <MemberPanel
      userId={userId}
      isEditing={isEditing}
      actions={(member) =>
        memberActions(member, {
          page,
          selfId: 'admin-1',
          connectionStatusById: new Map([[okta.id, 'active']]),
          onBlock: handlers.onBlock,
          onUnblock: handlers.onUnblock,
        })
      }
      onCancelEdit={() => {}}
      onSaved={handlers.onSaved}
      onClose={() => {}}
      onDirtyChange={() => {}}
    />,
    { wrapper: harness.wrapper },
  )
  return handlers
}

const openMenu = async () => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
  await screen.findByRole('menu')
}

const chooseMenuItem = async (name: string) => {
  await openMenu()
  fireEvent.click(screen.getByRole('menuitem', { name }))
  await flush()
}

const memberAccessReads = (harness: ReturnType<typeof createAdminTestHarness>) =>
  harness.requests.filter((request) => request.path === 'admin/org-agents/member-access/user-1')

const changes = (harness: ReturnType<typeof createAdminTestHarness>) =>
  harness.requests.filter((request) => request.method !== 'GET')

const save = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await flush()
}

const openGroupPicker = () => {
  const trigger = screen.getByRole('combobox', { name: 'Add group' })
  fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
  fireEvent.click(trigger)
}

const pickGroup = async (name: string) => {
  openGroupPicker()
  const option = await screen.findByRole('option', { name })
  fireEvent.pointerUp(option, { button: 0, pointerId: 1 })
  fireEvent.click(option)
  await flush()
}

describe('MemberPanel', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  /** A local member's backend where `rename` stands in for another admin renaming them. */
  const sharedMemberBackend = () => {
    const respond = backend(makeMember())
    let served = makeMember()
    return {
      rename: (name: string) => {
        served = makeMember({ name })
      },
      respond: (request: FakeRequest) =>
        request.method === 'GET' && request.path === 'admin/members/user-1' ? { body: served } : respond(request),
    }
  }

  describe('view', () => {
    it('is read-only, and opens the edit form from its menu', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      const { edit } = renderPanel(harness)
      await flush()

      expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
      await chooseMenuItem('Edit')
      expect(edit).toHaveBeenCalledWith('user-1')
    })

    it('resets only the selected member window and keeps prior spend visible', async () => {
      const harness = createAdminTestHarness(
        backend(makeMember(), undefined, undefined, { ...usageRow, monthQuotaNanoUsd: '0' }),
      )
      renderPanel(harness)
      await flush()
      expect(screen.getByText('$160.00')).toBeInTheDocument()
      expect(screen.getByText('Counted toward monthly limit')).toBeInTheDocument()
      expect(screen.getByText('$0.00 of $200')).toBeInTheDocument()
      expect(screen.queryByText('80%')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Reset quota' }))
      const dialog = within(screen.getByRole('alertdialog', { name: 'Reset quota for Ada Lovelace?' }))
      expect(dialog.getByRole('button', { name: 'Reset quota' })).toBeDisabled()
      fireEvent.click(dialog.getByRole('radio', { name: 'This month' }))
      fireEvent.click(dialog.getByRole('button', { name: 'Reset quota' }))
      await flush()
      expect(harness.requests.filter((r) => r.path === 'admin/usage-resets').map((r) => r.body)).toEqual([
        { target: { kind: 'member', userId: 'user-1' }, window: 'month' },
      ])
      expect(screen.getByText('Quota reset for Ada Lovelace.')).toBeInTheDocument()
    })
    it('keeps keyboard focus in the reset sheet on a phone', async () => {
      forceMobileViewport()
      try {
        const harness = createAdminTestHarness(backend(makeMember()))
        // The page shows the panel on this surface, which at phone width is a modal dialog with a focus trap.
        renderPanel({
          ...harness,
          wrapper: ({ children }) => (
            <harness.wrapper>
              <DetailPanelSurface open onClose={() => {}}>
                {children}
              </DetailPanelSurface>
            </harness.wrapper>
          ),
        })
        await flush()
        const panel = screen.getByRole('dialog')
        fireEvent.click(screen.getByRole('button', { name: 'Reset quota' }))
        await flush()
        const sheet = screen.getByRole('alertdialog', { name: 'Reset quota for Ada Lovelace?' })
        expect(panel).toContainElement(sheet)
        const radio = within(sheet).getByRole('radio', { name: 'This month' })
        // The panel's focus trap answers a focus outside itself by taking focus back.
        act(() => radio.focus())
        expect(radio).toHaveFocus()
      } finally {
        restoreViewport()
      }
    })

    it('shows the usage against each limit that applies, and saves a monthly limit of their own', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness)
      await flush()

      expect(screen.getByText('Usage')).toBeInTheDocument()
      const meters = screen.getAllByRole('progressbar').map((bar) => bar.getAttribute('aria-label'))
      expect(meters).toEqual(['5-hour limit used', '7-day limit used', 'Monthly limit used'])
      expect(screen.getByText('$15.40 of $15')).toBeInTheDocument()
      expect(screen.getByText('Limit reached')).toBeInTheDocument()
      expect(screen.getByText('$30.75 of $75')).toBeInTheDocument()
      expect(screen.getByText('41%')).toBeInTheDocument()
      expect(screen.getByText('This month')).toBeInTheDocument()
      expect(screen.getByText('$160.00 of $200')).toBeInTheDocument()
      expect(screen.getByText('80%')).toBeInTheDocument()
      expect(harness.requests.find((request) => request.path === 'admin/usage-members')?.search.get('userId')).toBe(
        'user-1',
      )

      fireEvent.click(screen.getByRole('button', { name: 'Usage limit for Ada Lovelace: $200 from Engineering' }))
      fireEvent.click(screen.getByRole('radio', { name: 'Custom amount' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '300' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await flush()

      expect(harness.requests.find((request) => request.method === 'PUT')?.body).toEqual({
        target: { kind: 'member', userId: 'user-1' },
        monthlyLimitCents: 30000,
      })
    })

    describe('own limit over a group limit', () => {
      const engineering = { groupId: 'g1', name: 'Engineering', cents: 20000 }
      const overridesLine = /^Overrides the .* group's limit$/

      it("says the member's own limit overrides their group's, naming the group", async () => {
        const usage = { ...usageRow, limit: { memberCents: 30000, group: engineering } }
        renderPanel(createAdminTestHarness(backend(makeMember(), undefined, undefined, usage)))
        await flush()

        expect(screen.getByText("Overrides the Engineering group's limit")).toBeInTheDocument()
      })

      it('says nothing when the member has their own limit and no group has one', async () => {
        const usage = { ...usageRow, limit: { memberCents: 30000, group: null } }
        renderPanel(createAdminTestHarness(backend(makeMember(), undefined, undefined, usage)))
        await flush()

        expect(screen.getByRole('button', { name: /^Usage limit for Ada Lovelace: \$300 / })).toBeInTheDocument()
        expect(screen.queryByText(overridesLine)).toBeNull()
      })

      it('says nothing when the member inherits the limit of their group', async () => {
        renderPanel(createAdminTestHarness(backend(makeMember())))
        await flush()

        expect(screen.getByRole('button', { name: /from Engineering$/ })).toBeInTheDocument()
        expect(screen.queryByText(overridesLine)).toBeNull()
      })
    })

    it("links to the usage screen filtered to the member's id", async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness)
      await flush()

      expect(screen.getByRole('link', { name: 'View usage' })).toHaveAttribute('href', '/admin/usage?userId=user-1')
    })

    it('labels what the IdP manages', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('active', { requiresSso: true })))
      renderPanel(harness)
      await flush()

      expect(screen.getByText(/Managed by Okta/)).toBeInTheDocument()
      expect(screen.getByText(/SSO only/)).toBeInTheDocument()
    })

    it('offers Block from its menu', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      const { onBlock } = renderPanel(harness)
      await flush()

      await chooseMenuItem('Block')
      expect(onBlock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }))
    })

    it("doesn't offer to block yourself", async () => {
      const harness = createAdminTestHarness(backend(makeMember({ userId: 'admin-1' })))
      renderPanel(harness, { userId: 'admin-1' })
      await flush()

      await openMenu()
      expect(screen.queryByRole('menuitem', { name: 'Block' })).not.toBeInTheDocument()
    })

    it('shows the block reason, and offers Unblock instead', async () => {
      const blocked = makeMember({
        access: { allowed: false, reason: 'blocked' },
        blocked: { at: '2026-11-02T00:00:00.000Z', by: 'admin-1', reason: 'Lost laptop' },
      })
      const harness = createAdminTestHarness(backend(blocked))
      const { onUnblock } = renderPanel(harness)
      await flush()

      expect(screen.getByText('Blocked by an admin')).toBeInTheDocument()
      expect(screen.getByText(/Lost laptop/)).toBeInTheDocument()
      await chooseMenuItem('Unblock')
      expect(onUnblock).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }))
    })

    it.each([
      { from: 'local', label: 'Granted by an admin' },
      { from: 'bootstrap', label: 'Bootstrap admin' },
    ] as const)('labels a $from admin grant', async ({ from, label }) => {
      const harness = createAdminTestHarness(backend(makeMember({ roles: [{ role: 'admin', from }] })))
      renderPanel(harness)
      await flush()

      expect(screen.getByText(label)).toBeInTheDocument()
    })

    it("gives a local admin's email-code sign-in address for when the identity provider is down", async () => {
      const harness = createAdminTestHarness(backend(makeMember({ roles: [{ role: 'admin', from: 'local' }] })))
      renderPanel(harness)
      await flush()

      expect(screen.getByText('Can sign in without your identity provider')).toBeInTheDocument()
      expect(screen.getByLabelText('Email-code sign-in address')).toHaveValue(`${window.location.origin}/`)
    })

    it('gives a SCIM-only admin the email-code address too, since no identity provider requires SSO of them', async () => {
      const harness = createAdminTestHarness(
        backend(makeScimMember('active', { roles: [{ role: 'admin', from: 'local' }] })),
      )
      renderPanel(harness)
      await flush()

      expect(screen.getByText('Can sign in without your identity provider')).toBeInTheDocument()
      expect(screen.getByLabelText('Email-code sign-in address')).toHaveValue(`${window.location.origin}/`)
    })

    it('says an admin the identity provider requires SSO of depends on it to sign in', async () => {
      const member = makeScimMember('active', { roles: [{ role: 'admin', from: 'local' }], requiresSso: true })
      const harness = createAdminTestHarness(backend(member))
      renderPanel(harness)
      await flush()

      expect(screen.getByText('Signs in only through Okta')).toBeInTheDocument()
      expect(screen.queryByLabelText('Email-code sign-in address')).not.toBeInTheDocument()
    })

    it('says nothing about signing in without the identity provider for a member who is not an admin', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness)
      await flush()

      expect(screen.getAllByText('Ada Lovelace').length).toBeGreaterThan(0)
      expect(screen.queryByText(/sign in without your identity provider/)).not.toBeInTheDocument()
      expect(screen.queryByLabelText('Email-code sign-in address')).not.toBeInTheDocument()
    })

    it('detaches a link the IdP deleted, after a confirm', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('removed')))
      renderPanel(harness)
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Detach from Okta' }))
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Detach' }))
      await flush()

      expect(changes(harness)).toMatchObject([
        { method: 'POST', path: 'admin/members/user-1/connections/conn-1/detach' },
      ])
    })

    it('disables detaching a link the IdP still vouches for', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('active')))
      renderPanel(harness)
      await flush()

      expect(screen.getByRole('button', { name: 'Detach from Okta' })).toHaveAccessibleDescription(
        'The identity provider still vouches for them. Remove them there first.',
      )
    })

    it('lists the groups the member is in, each linking to the group', async () => {
      const harness = createAdminTestHarness(
        backend(makeMember({ groups: [{ id: 'g2', name: 'Design', source: localSource }] })),
      )
      renderPanel(harness)
      await flush()

      expect(screen.getByRole('link', { name: 'Design' })).toHaveAttribute('href', '/admin/groups')
    })

    it('badges a synced group with the connection it comes from', async () => {
      const harness = createAdminTestHarness(backend(makeMember({ groups: [synced] })))
      renderPanel(harness)
      await flush()

      expect(screen.getByRole('link', { name: 'Engineering' })).toHaveAttribute('href', '/admin/groups')
      expect(screen.getByText('Northwind')).toBeInTheDocument()
    })

    it('lists the agents the member may use, and the group each reaches them through', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness)
      await flush()

      expect(screen.getByRole('link', { name: 'Reviewer' })).toHaveAttribute('href', '/admin/agents')
      expect(screen.getByText('From Ops')).toBeInTheDocument()
    })

    it('says so when the member may use no agent', async () => {
      const respond = backend(makeMember())
      const harness = createAdminTestHarness((request) =>
        request.path === 'admin/org-agents/member-access/user-1' ? { body: { items: [] } } : respond(request),
      )
      renderPanel(harness)
      await flush()

      expect(screen.getByText('No agents with access.')).toBeInTheDocument()
    })

    it('reads their agents again after a detach, which can drop the groups that reached one', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('removed')))
      renderPanel(harness)
      await flush()
      expect(memberAccessReads(harness)).toHaveLength(1)

      fireEvent.click(screen.getByRole('button', { name: 'Detach from Okta' }))
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Detach' }))
      await flush()

      expect(memberAccessReads(harness)).toHaveLength(2)
    })

    it('offers permanent deletion, disabled while the IdP vouches for or has only suspended them', async () => {
      const { patch: patchActive } = renderPanel(createAdminTestHarness(backend(makeMember())))
      await flush()
      await chooseMenuItem('Delete')
      expect(patchActive).toHaveBeenCalledWith({ removeId: 'user-1' })
      cleanup()

      renderPanel(createAdminTestHarness(backend(makeScimMember('active'))))
      await flush()
      expect(
        screen.getAllByText('The identity provider still vouches for them. Remove them there first.'),
      ).not.toHaveLength(0)
      await openMenu()
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveAttribute('aria-disabled', 'true')
      cleanup()

      const suspended = makeScimMember('suspended', { access: { allowed: false, reason: 'deprovisioned' } })
      renderPanel(createAdminTestHarness(backend(suspended)))
      await flush()
      expect(
        screen.getByText('The identity provider can reactivate them. Delete the user there first.'),
      ).toBeInTheDocument()
      await openMenu()
      expect(screen.getByRole('menuitem', { name: 'Delete' })).toHaveAttribute('aria-disabled', 'true')
      cleanup()

      const removed = makeScimMember('removed', { access: { allowed: false, reason: 'deprovisioned' } })
      const { patch } = renderPanel(createAdminTestHarness(backend(removed)))
      await flush()
      expect(screen.getByText('Removed by the identity provider')).toBeInTheDocument()
      await chooseMenuItem('Delete')
      expect(patch).toHaveBeenCalledWith({ removeId: 'user-1' })
    })
  })

  describe('edit form', () => {
    it('renames a local member, then hands back to the view', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      const { onSaved } = renderPanel(harness, { isEditing: true })
      await flush()

      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada King' } })
      await save()

      expect(changes(harness)).toMatchObject([
        { method: 'PATCH', path: 'admin/members/user-1', body: { name: 'Ada King' } },
      ])
      expect(onSaved).toHaveBeenCalledTimes(1)
    })

    it('saves a change for a member with no name', async () => {
      const harness = createAdminTestHarness(backend(makeMember({ name: '' })))
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      await save()

      expect(changes(harness)).toMatchObject([{ method: 'POST', path: 'admin/members/user-1/roles' }])
    })

    it('keeps the name read-only when the IdP manages it', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('active')))
      renderPanel(harness, { isEditing: true })
      await flush()

      expect(screen.getByLabelText('Name')).toBeDisabled()
    })

    it('changes a local member email', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@new.test' } })
      await save()

      expect(changes(harness).map(({ method, path, body }) => ({ method, path, body }))).toEqual([
        { method: 'PATCH', path: 'admin/members/user-1', body: { email: 'ada@new.test' } },
      ])
    })

    it('keeps the email read-only when the IdP manages it', async () => {
      const harness = createAdminTestHarness(backend(makeScimMember('active')))
      renderPanel(harness, { isEditing: true })
      await flush()

      expect(screen.getByLabelText('Email')).toBeDisabled()
    })

    it('keeps an unsaved name edit when a refresh brings in another admin’s rename', async () => {
      const shared = sharedMemberBackend()
      const harness = createAdminTestHarness(shared.respond)
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada King' } })
      shared.rename('Augusta Ada')
      await harness.queryClient.invalidateQueries()
      await flush()

      expect(screen.getByLabelText('Name')).toHaveValue('Ada King')
    })

    it('shows another admin’s rename when there is no unsaved name edit', async () => {
      const shared = sharedMemberBackend()
      const harness = createAdminTestHarness(shared.respond)
      renderPanel(harness, { isEditing: true })
      await flush()

      shared.rename('Augusta Ada')
      await harness.queryClient.invalidateQueries()
      await flush()

      expect(screen.getByLabelText('Name')).toHaveValue('Augusta Ada')
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    })

    it('grants admin on Save', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      expect(changes(harness)).toEqual([])
      await save()

      expect(changes(harness)).toMatchObject([
        { method: 'POST', path: 'admin/members/user-1/roles', body: { role: 'admin' } },
      ])
    })

    it('revokes a local admin grant on Save', async () => {
      const harness = createAdminTestHarness(backend(makeMember({ roles: [{ role: 'admin', from: 'local' }] })))
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      await save()

      expect(changes(harness)).toMatchObject([{ method: 'DELETE', path: 'admin/members/user-1/roles/admin' }])
    })

    it('previews the agents the edited groups reach', async () => {
      const ops = { id: 'g1', name: 'Ops', source: localSource }
      const harness = createAdminTestHarness(backend(makeMember({ groups: [ops] })))
      renderPanel(harness, { isEditing: true })
      await flush()
      expect(screen.getByText('Reviewer')).toBeInTheDocument()

      await pickGroup('Design')
      expect(screen.getByText('Designer')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Remove from Ops' }))
      const confirm = screen.getByRole('alertdialog', { name: 'Remove Ada Lovelace from Ops?' })
      fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
      await flush()
      expect(screen.queryByText('Reviewer')).not.toBeInTheDocument()
      expect(changes(harness)).toEqual([])
    })

    it('previews no agents for a member without access, whatever groups the edit picks', async () => {
      const blocked = makeMember({
        access: { allowed: false, reason: 'blocked' },
        blocked: { at: '2026-11-02T00:00:00.000Z', by: 'admin-1', reason: null },
      })
      const respond = backend(blocked)
      const harness = createAdminTestHarness((request) =>
        request.path.startsWith('admin/org-agents/member-access/') ? { body: { items: [] } } : respond(request),
      )
      renderPanel(harness, { isEditing: true })
      await flush()

      await pickGroup('Design')

      expect(screen.queryByText('Designer')).not.toBeInTheDocument()
      expect(screen.getByText('No agents with access.')).toBeInTheDocument()
    })

    it('adds the member to a group on Save', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness, { isEditing: true })
      await flush()

      await pickGroup('Design')
      await save()

      expect(changes(harness)).toMatchObject([
        { method: 'POST', path: 'admin/groups/g2/members', body: { userId: 'user-1' } },
      ])
    })

    it('lists a picked group below the picker and stops offering it', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness, { isEditing: true })
      await flush()

      await pickGroup('Design')

      expect(screen.getByRole('button', { name: 'Remove from Design' })).toBeInTheDocument()
      openGroupPicker()
      await flush()
      expect(screen.queryByRole('option', { name: 'Design' })).toBeNull()
    })

    it('lists synced groups with their connection and no remove button, and never changes them', async () => {
      const harness = createAdminTestHarness(backend(makeMember({ groups: [synced] })))
      renderPanel(harness, { isEditing: true })
      await flush()

      expect(screen.getByText('Engineering')).toBeInTheDocument()
      expect(screen.getByText('Northwind')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Engineering' })).toBeNull()
      expect(screen.getByRole('button', { name: 'What is this for?' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Remove.*Engineering/ })).toBeNull()

      await pickGroup('Design')
      await save()

      expect(changes(harness)).toMatchObject([
        { method: 'POST', path: 'admin/groups/g2/members', body: { userId: 'user-1' } },
      ])
      expect(harness.requests.find((request) => request.path === 'admin/groups')?.search.get('source')).toBe('local')
    })

    it('asks before removing the member from a group, then removes them on Save', async () => {
      const harness = createAdminTestHarness(
        backend(makeMember({ groups: [{ id: 'g1', name: 'Ops', source: localSource }] })),
      )
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Remove from Ops' }))
      const confirm = screen.getByRole('alertdialog', { name: 'Remove Ada Lovelace from Ops?' })
      fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
      await flush()
      expect(screen.queryByRole('button', { name: 'Remove from Ops' })).toBeNull()
      expect(changes(harness)).toEqual([])
      await save()

      expect(changes(harness)).toMatchObject([{ method: 'DELETE', path: 'admin/groups/g1/members/user-1' }])
    })

    it('reads their agents again after a group change, since the read stays mounted under the form', async () => {
      const harness = createAdminTestHarness(backend(makeMember()))
      renderPanel(harness, { isEditing: true })
      await flush()
      expect(memberAccessReads(harness)).toHaveLength(1)

      await pickGroup('Design')
      await save()

      expect(memberAccessReads(harness)).toHaveLength(2)
    })

    it('loads every page of groups into the picker', async () => {
      const respond = backend(makeMember())
      const harness = createAdminTestHarness((request) => {
        if (request.path !== 'admin/groups') {
          return respond(request)
        }
        return request.search.get('cursor') === 'c2'
          ? { body: { items: [{ id: 'g3', name: 'Sales', source: localSource }], nextCursor: null } }
          : { body: { items: [{ id: 'g2', name: 'Design', source: localSource }], nextCursor: 'c2' } }
      })
      renderPanel(harness, { isEditing: true })
      await flush()

      openGroupPicker()
      expect(await screen.findByRole('option', { name: 'Design' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: 'Sales' })).toBeInTheDocument()
      // A picker that follows every cursor asks for the largest page.
      const pages = harness.requests.filter((request) => request.path === 'admin/groups')
      expect(pages.map((request) => request.search.get('limit'))).toEqual(['100', '100'])
    })

    it('leaves alone a group another admin added while this admin edited the groups', async () => {
      const ops = { id: 'g1', name: 'Ops', source: localSource }
      const respond = backend(makeMember({ groups: [ops] }))
      let served = makeMember({ groups: [ops] })
      const harness = createAdminTestHarness((request) =>
        request.method === 'GET' && request.path === 'admin/members/user-1' ? { body: served } : respond(request),
      )
      renderPanel(harness, { isEditing: true })
      await flush()

      await pickGroup('Design')
      served = makeMember({ groups: [ops, { id: 'g3', name: 'Sales', source: localSource }] })
      await harness.queryClient.invalidateQueries()
      await flush()
      await save()

      expect(changes(harness)).toMatchObject([{ method: 'POST', path: 'admin/groups/g2/members' }])
      expect(changes(harness)).toHaveLength(1)
    })

    it('changes the groups before revoking the admin grant, which runs last', async () => {
      const harness = createAdminTestHarness(backend(makeMember({ roles: [{ role: 'admin', from: 'local' }] })))
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      await pickGroup('Design')
      await save()

      expect(changes(harness)).toMatchObject([
        { method: 'POST', path: 'admin/groups/g2/members' },
        { method: 'DELETE', path: 'admin/members/user-1/roles/admin' },
      ])
    })

    it('locks the fields while saving', async () => {
      const respond = backend(makeMember())
      const held = Promise.withResolvers<void>()
      const harness = createAdminTestHarness(async (request) => {
        if (request.method === 'PATCH') {
          await held.promise
        }
        return respond(request)
      })
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada King' } })
      await save()

      expect(screen.getByLabelText('Name')).toBeDisabled()
      expect(screen.getByRole('switch', { name: 'Admin' })).toBeDisabled()
      expect(screen.getByRole('combobox', { name: 'Add group' })).toBeDisabled()
      held.resolve()
      await flush()
      expect(screen.getByLabelText('Name')).toBeEnabled()
    })

    it('confirms before a save takes away your own last admin role', async () => {
      const self = makeMember({ userId: 'admin-1', roles: [{ role: 'admin', from: 'bootstrap' }] })
      const harness = createAdminTestHarness(backend(self))
      renderPanel(harness, { userId: 'admin-1', isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      await save()
      expect(changes(harness)).toEqual([])

      fireEvent.click(screen.getByRole('button', { name: 'Save and lose admin' }))
      await flush()
      expect(changes(harness)).toMatchObject([{ method: 'DELETE', path: 'admin/members/admin-1/roles/admin' }])
    })

    it('shows a refused change in the form', async () => {
      const harness = createAdminTestHarness(
        backend(makeMember(), { status: 409, body: { code: 'FIELD_MANAGED_BY_IDP' } }),
      )
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Ada King' } })
      await save()

      expect(screen.getByRole('alert')).toBeInTheDocument()
    })

    it('says why the last admin cannot step down', async () => {
      const harness = createAdminTestHarness(
        backend(makeMember({ roles: [{ role: 'admin', from: 'local' }] }), {
          status: 409,
          body: { code: 'LAST_ADMIN' },
        }),
      )
      renderPanel(harness, { isEditing: true })
      await flush()

      fireEvent.click(screen.getByRole('switch', { name: 'Admin' }))
      await save()

      expect(screen.getByRole('alert')).toHaveTextContent('This is the last admin. Make someone else an admin first.')
    })
  })
})
