/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, flush } from '../../test-utils'
import type { FakeRequest } from '../../test-utils'
import { ada, engineering, groupBackend, ops } from './group-fixtures'
import { GroupsPage } from './groups-page'

const openOps = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Open Ops' }))
  await flush()
}

const chooseMenuItem = async (name: string) => {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
  fireEvent.click(await screen.findByRole('menuitem', { name }))
  await flush()
}

/** Open Ops, then its edit form from the view panel's menu. */
const editOps = async () => {
  await openOps()
  await chooseMenuItem('Edit')
}

const save = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await flush()
}

describe('GroupsPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists groups with their member count, 50 at a time', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    expect(screen.getByText('1 member')).toBeInTheDocument()
    expect(harness.requests.find((request) => request.path === 'admin/groups')?.search.get('limit')).toBe('50')
  })

  it('shows one error state with Try again when the admin server is unreachable, then recovers the list and its limits', async () => {
    const respond = groupBackend()
    let reachable = false
    const harness = createAdminTestHarness((request) => {
      if (!reachable) {
        throw new TypeError('Failed to fetch')
      }
      return respond(request)
    })
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load this list")
    expect(screen.getByRole('alert')).toHaveTextContent("Can't reach the admin server")
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull()

    reachable = true
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await flush()
    expect(screen.getByRole('button', { name: 'Open Ops' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Usage limit for Ops: $200 per month' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the loaded groups and shows the error inline when Load more fails', async () => {
    const respond = groupBackend()
    const harness = createAdminTestHarness((request) => {
      if (request.path !== 'admin/groups') {
        return respond(request)
      }
      if (request.search.get('cursor')) {
        return { status: 500, body: {} }
      }
      return { body: { items: [ops], nextCursor: 'c2' } }
    })
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await flush()
    expect(screen.getByRole('button', { name: 'Open Ops' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    expect(screen.queryByText("Couldn't load this list")).toBeNull()
  })

  it('searches the groups on the server, and says when nothing matches', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Search' }))
    fireEvent.change(screen.getByPlaceholderText('Search groups'), { target: { value: ' op ' } })
    await flush()
    await flush()
    expect(harness.requests.at(-1)?.search.get('q')).toBe('op')
    expect(screen.getByRole('button', { name: 'Open Ops' })).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('Search groups'), { target: { value: 'zzz' } })
    await flush()
    await flush()
    expect(harness.requests.at(-1)?.search.get('q')).toBe('zzz')
    expect(screen.queryByRole('button', { name: 'Open Ops' })).toBeNull()
    expect(screen.getByText('No matching groups.')).toBeInTheDocument()
    expect(screen.queryByText('No groups yet')).toBeNull()
  })

  it('shows an empty state that creates the first group', async () => {
    const respond = groupBackend()
    const harness = createAdminTestHarness((request) =>
      request.method === 'GET' && request.path === 'admin/groups'
        ? { body: { items: [], nextCursor: null } }
        : respond(request),
    )
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    expect(screen.getByText('No groups yet')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create your first group' }))
    await flush()
    expect(screen.getByLabelText('Name')).toBeInTheDocument()
  })

  it("shows each group's limit on its row and saves a change from there", async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Usage limit for Ops: $200 per month' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '250' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(harness.requests.find((request) => request.method === 'PUT')?.body).toEqual({
      target: { kind: 'group', groupId: 'g1' },
      monthlyLimitCents: 25000,
    })
    // The row's click did not open the group's panel.
    expect(screen.queryByRole('heading', { name: 'Ops' })).toBeNull()
  })

  it("has a Usage limit section in the group's panel, for a synced group too", async () => {
    const respond = groupBackend()
    const harness = createAdminTestHarness((request) => {
      if (request.method !== 'GET') {
        return respond(request)
      }
      if (request.path === 'admin/groups') {
        return { body: { items: [engineering], nextCursor: null } }
      }
      if (request.path === 'admin/groups/scim-g1') {
        return { body: engineering }
      }
      return request.path === 'admin/groups/scim-g1/members'
        ? { body: { items: [], nextCursor: null } }
        : respond(request)
    })
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Open Engineering' }))
    await flush()

    expect(screen.getByText('Usage limit')).toBeInTheDocument()
    // The row's control and the panel's.
    const triggers = screen.getAllByRole('button', { name: 'Usage limit for Engineering: No limit' })
    expect(triggers).toHaveLength(2)

    fireEvent.click(triggers[1]!)
    fireEvent.click(screen.getByRole('radio', { name: 'Custom amount' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '75' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()

    expect(harness.requests.find((request) => request.method === 'PUT')?.body).toEqual({
      target: { kind: 'group', groupId: 'scim-g1' },
      monthlyLimitCents: 7500,
    })
  })

  it('shows the limits error above the list and in the open group, then Try again restores the controls', async () => {
    const respond = groupBackend()
    let reachable = false
    const harness = createAdminTestHarness((request) => {
      if (!reachable && request.path === 'admin/usage-limits') {
        throw new TypeError('Failed to fetch')
      }
      return respond(request)
    })
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    expect(screen.getByRole('button', { name: 'Open Ops' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent("Can't reach the admin server")
    expect(screen.queryByRole('button', { name: /^Usage limit for/ })).toBeNull()

    await openOps()
    // The page's error and the panel's, from the one failed read.
    expect(screen.getAllByRole('alert')).toHaveLength(2)
    expect(screen.getByText('Usage limit')).toBeInTheDocument()
    expect(screen.queryByText(/No limit/)).toBeNull()

    reachable = true
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]!)
    await flush()

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Usage limit for Ops: $200 per month' })).toHaveLength(2)
  })

  it('opens a group read-only, with its members linked to their panels', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await openOps()

    expect(screen.getByRole('link', { name: 'Ada Lovelace' })).toHaveAttribute('href', '/admin/members')
    expect(screen.getByRole('heading', { name: 'Ops' })).toBeInTheDocument()
    const members = harness.requests.find((request) => request.path === 'admin/groups/g1/members')
    expect(members?.search.get('limit')).toBe('50')
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove Ada Lovelace from the group' })).not.toBeInTheDocument()
  })

  it('lists the agents shared with the group, each linking to its panel', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await openOps()

    expect(screen.getByRole('link', { name: 'Reviewer' })).toHaveAttribute('href', '/admin/agents')
  })

  it('says so when no agent is shared with the group', async () => {
    const respond = groupBackend()
    const harness = createAdminTestHarness((request) =>
      request.path === 'admin/org-agents/grants' ? { body: { items: [] } } : respond(request),
    )
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await openOps()

    expect(screen.getByText('No agents shared with this group.')).toBeInTheDocument()
  })

  it('creates a group, with no admin switch, then shows it', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'New Group' }))
    await flush()
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled()
    expect(screen.queryByRole('switch')).toBeNull()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Design' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await flush()

    expect(harness.requests.filter((request) => request.method === 'POST')).toMatchObject([
      { path: 'admin/groups', body: { name: 'Design', description: '' } },
    ])
    await flush()
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Design' })).toBeInTheDocument()
  })

  it('renames a group from the edit form, then goes back to its view', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Operations' } })
    await save()

    expect(harness.requests.find((request) => request.method === 'PATCH')).toMatchObject({
      path: 'admin/groups/g1',
      body: { name: 'Operations' },
    })
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
  })

  it('locks the form while a save is in flight', async () => {
    const respond = groupBackend()
    const reply = Promise.withResolvers<void>()
    const harness = createAdminTestHarness(async (request) => {
      if (request.method === 'PATCH') {
        await reply.promise
      }
      return respond(request)
    })
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Operations' } })
    await save()

    expect(screen.getByLabelText('Name')).toBeDisabled()
    expect(screen.getByLabelText('Description')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove Ada Lovelace from the group' })).toBeDisabled()
    reply.resolve()
    await flush()
  })

  it("opens the edit form from the row's context menu", async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Ops' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }))
    await flush()

    expect(screen.getByLabelText('Name')).toHaveValue('Ops')
  })

  it('goes back to the view on Cancel, without saving', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()

    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument()
    expect(harness.requests.filter((request) => request.method !== 'GET')).toEqual([])
  })

  /** The groups backend, with `rename` standing in for another admin renaming Ops. */
  const sharedGroupBackend = () => {
    const respond = groupBackend()
    let served = ops
    return {
      rename: (name: string) => {
        served = { ...ops, name }
      },
      respond: (request: FakeRequest) =>
        request.method === 'GET' && request.path === 'admin/groups/g1' ? { body: served } : respond(request),
    }
  }

  it('keeps an unsaved edit, and shows another admin’s rename in the field it left alone', async () => {
    const backend = sharedGroupBackend()
    const harness = createAdminTestHarness(backend.respond)
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'On call this week' } })
    backend.rename('Platform')
    await harness.queryClient.invalidateQueries()
    await flush()

    expect(screen.getByLabelText('Description')).toHaveValue('On call this week')
    expect(screen.getByLabelText('Name')).toHaveValue('Platform')
  })

  it('saves only the field this admin edited, so another admin’s rename stands', async () => {
    const backend = sharedGroupBackend()
    const harness = createAdminTestHarness(backend.respond)
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'On call this week' } })
    backend.rename('Platform')
    await harness.queryClient.invalidateQueries()
    await flush()
    await save()

    expect(harness.requests.find((request) => request.method === 'PATCH')?.body).toEqual({
      description: 'On call this week',
    })
  })

  it('shows another admin’s rename in the form when there is nothing unsaved', async () => {
    const backend = sharedGroupBackend()
    const harness = createAdminTestHarness(backend.respond)
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    backend.rename('Platform')
    await harness.queryClient.invalidateQueries()
    await flush()

    expect(screen.getByLabelText('Name')).toHaveValue('Platform')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('asks before removing a member, then removes them on Save', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await editOps()

    fireEvent.click(screen.getByRole('button', { name: 'Remove Ada Lovelace from the group' }))
    const confirm = screen.getByRole('alertdialog', { name: 'Remove Ada Lovelace from Ops?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Remove' }))
    await flush()
    expect(screen.queryByText('Ada Lovelace')).toBeNull()
    expect(harness.requests.filter((request) => request.method === 'DELETE')).toEqual([])
    await save()

    expect(harness.requests.find((request) => request.method === 'DELETE')?.path).toBe('admin/groups/g1/members/user-1')
  })

  it('deletes a group after a confirm', async () => {
    const harness = createAdminTestHarness(groupBackend())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()
    await openOps()

    await chooseMenuItem('Delete')
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete group' }))
    await flush()

    expect(harness.requests.find((request) => request.method === 'DELETE')?.path).toBe('admin/groups/g1')
  })

  /** The groups backend, also serving the synced group `engineering` with Ada in it. */
  const withSyncedGroup = () => {
    const respond = groupBackend()
    return (request: FakeRequest) => {
      if (request.method === 'GET' && request.path === 'admin/groups') {
        return { body: { items: [engineering, ops], nextCursor: null } }
      }
      if (request.path === 'admin/groups/scim-g1') {
        return { body: engineering }
      }
      if (request.path === 'admin/groups/scim-g1/members') {
        return { body: { items: [ada], nextCursor: null } }
      }
      return respond(request)
    }
  }

  it('lists a synced group beside local ones, badged with its connection, with no actions', async () => {
    const harness = createAdminTestHarness(withSyncedGroup())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    const row = screen.getByRole('button', { name: 'Open Engineering' })
    expect(within(row).getByText('Northwind')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: 'Open Ops' })).queryByText('Northwind')).toBeNull()

    fireEvent.contextMenu(row)
    await flush()
    expect(screen.queryByRole('menuitem', { name: 'Edit' })).toBeNull()

    fireEvent.contextMenu(screen.getByRole('button', { name: 'Open Ops' }))
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toBeInTheDocument()
  })

  it('opens a synced group read-only, naming the IdP that manages it', async () => {
    const harness = createAdminTestHarness(withSyncedGroup())
    render(<GroupsPage />, { wrapper: harness.wrapper })
    await flush()

    fireEvent.click(screen.getByRole('button', { name: 'Open Engineering' }))
    await flush()

    expect(screen.getByRole('link', { name: 'Ada Lovelace' })).toHaveAttribute('href', '/admin/members')
    expect(screen.getAllByText('Northwind').length).toBeGreaterThan(0)
    expect(screen.getByText('Managed by Northwind')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull()
    expect(screen.queryByLabelText('Name')).toBeNull()
  })
})
