/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness, flush, type FakeReply, type FakeRequest } from '../../test-utils'
import { makeMember } from '../members/member-fixtures'
import { MemberLimitsDialog } from './member-limits-dialog'

const members = [makeMember(), makeMember({ userId: 'user-2', email: 'bob@example.com', name: 'Bob' })]

const renderDialog = (saveReply: FakeReply = { status: 204 }) => {
  const harness = createAdminTestHarness((request) =>
    request.method === 'PUT' ? saveReply : { body: { items: members, nextCursor: null } },
  )
  const onOpenChange = mock()
  render(<MemberLimitsDialog open onOpenChange={onOpenChange} />, { wrapper: harness.wrapper })
  const saves = (): FakeRequest[] => harness.requests.filter((request) => request.method === 'PUT')
  return { onOpenChange, saves }
}

const pick = async (...names: string[]) => {
  fireEvent.click(screen.getByRole('combobox', { name: 'Add members' }))
  await flush()
  for (const name of names) {
    fireEvent.click(screen.getByRole('option', { name: new RegExp(name) }))
  }
  fireEvent.keyDown(screen.getByRole('option', { name: new RegExp(names[0]!) }), { key: 'Escape' })
  await flush()
}

const clickSave = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await flush()
}

describe('MemberLimitsDialog', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lists the members picked, each removable, and saves the amount for all of them in cents', async () => {
    const { onOpenChange, saves } = renderDialog()
    await flush()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    await pick('Ada Lovelace', 'Bob')
    expect(screen.getByText('2 of 100 picked')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Bob from the list' }))
    expect(screen.queryByRole('button', { name: 'Remove Bob from the list' })).toBeNull()

    fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '75' } })
    await clickSave()

    expect(saves().map((request) => request.body)).toEqual([{ userIds: ['user-1'], monthlyLimitCents: 7500 }])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('greys out the earlier results while a search settles, and picks any option once it is enabled', async () => {
    renderDialog()
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Add members' }))
    await flush()
    fireEvent.change(screen.getByPlaceholderText('Search by name or email'), { target: { value: 'bob' } })

    const bob = () => screen.getByRole('option', { name: /Bob/ })
    expect(bob()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(bob())
    expect(screen.queryByText(/of 100 picked/)).toBeNull()

    // One pass runs the debounce, the next answers the search it starts.
    await flush()
    await flush()
    expect(bob()).toHaveAttribute('aria-disabled', 'false')
    fireEvent.click(bob())
    expect(screen.getByText('1 of 100 picked')).toBeInTheDocument()
  })

  it('keeps a picked member when Enter is pressed before a new search settles', async () => {
    renderDialog()
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Add members' }))
    await flush()
    fireEvent.click(screen.getByRole('option', { name: /Ada Lovelace/ }))
    expect(screen.getByText('1 of 100 picked')).toBeInTheDocument()

    const search = screen.getByPlaceholderText('Search by name or email')
    fireEvent.change(search, { target: { value: 'Bob' } })
    expect(screen.getByRole('option', { name: /Ada Lovelace/ })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(search, { key: 'Enter' })

    expect(screen.getByText('1 of 100 picked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove Ada Lovelace from the list' })).toBeEnabled()
  })

  it('loads more matching members from the list, until the last page', async () => {
    const carol = makeMember({ userId: 'user-3', email: 'carol@example.com', name: 'Carol' })
    const harness = createAdminTestHarness(({ search }) => ({
      body: search.get('cursor') ? { items: [carol], nextCursor: null } : { items: members, nextCursor: 'page-2' },
    }))
    render(<MemberLimitsDialog open onOpenChange={mock()} />, { wrapper: harness.wrapper })
    await flush()
    fireEvent.click(screen.getByRole('combobox', { name: 'Add members' }))
    await flush()
    expect(screen.queryByRole('option', { name: /Carol/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await flush()
    fireEvent.click(screen.getByRole('option', { name: /Carol/ }))
    expect(screen.getByText('1 of 100 picked')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull()
  })

  it('removes their own limits with null, and turns the amount off', async () => {
    const { saves } = renderDialog()
    await flush()
    await pick('Ada Lovelace')
    fireEvent.click(screen.getByRole('radio', { name: 'Remove their own limit' }))
    expect(screen.getByRole('textbox', { name: 'Monthly limit in dollars' })).toBeDisabled()
    await clickSave()

    expect(saves()[0]?.body).toEqual({ userIds: ['user-1'], monthlyLimitCents: null })
  })

  it('refuses an invalid amount inline without a request', async () => {
    const { saves } = renderDialog()
    await flush()
    await pick('Ada Lovelace')
    fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '0' } })

    expect(screen.getByRole('alert')).toHaveTextContent('Enter an amount from $0.01 to $1,000,000')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(saves()).toHaveLength(0)
  })

  it('shows the refusal and stays open when the save fails', async () => {
    const { onOpenChange } = renderDialog({ status: 404, body: { code: 'NOT_FOUND' } })
    await flush()
    await pick('Ada Lovelace')
    fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value: '10' } })
    await clickSave()

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})
