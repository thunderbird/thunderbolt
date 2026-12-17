/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { ComponentProps } from 'react'
import { forceMobileViewport, restoreViewport } from '@/test-utils/viewport'
import { createAdminTestHarness, flush, type FakeRequest } from '../../test-utils'
import { UsageLimitControl } from './usage-limit-control'

const memberTarget = { kind: 'member', userId: 'user-1' } as const

/** The control on a harness that answers every save with 204; returns the saves it received. */
const renderControl = (props: Partial<ComponentProps<typeof UsageLimitControl>> = {}) => {
  const harness = createAdminTestHarness(() => ({ status: 204 }))
  render(<UsageLimitControl target={memberTarget} name="Ada" ownCents={null} {...props} />, {
    wrapper: harness.wrapper,
  })
  const saves = (): FakeRequest[] => harness.requests.filter((request) => request.method === 'PUT')
  return { saves }
}

const openPopover = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^Usage limit for Ada/ }))
  await flush()
}

const typeAmount = (value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }), { target: { value } })

const clickSave = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await flush()
}

describe('UsageLimitControl', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('says what applies: the own limit, the group limit it comes from, or none', () => {
    renderControl({ ownCents: 15000, groupLimit: { name: 'Engineering', cents: 20000 } })
    expect(screen.getByRole('button', { name: /^Usage limit for Ada/ })).toHaveTextContent('$150.00 / month')
    cleanup()

    renderControl({ groupLimit: { name: 'Engineering', cents: 20000 } })
    expect(screen.getByRole('button', { name: /^Usage limit for Ada/ })).toHaveTextContent('From Engineering: $200.00')
    cleanup()

    renderControl()
    expect(screen.getByRole('button', { name: /^Usage limit for Ada/ })).toHaveTextContent('No limit')
  })

  it('offers the group limit to a member, and No limit to a group', async () => {
    renderControl({ groupLimit: { name: 'Engineering', cents: 20000 } })
    await openPopover()
    expect(screen.getByRole('radio', { name: 'Use group limit ($200.00)' })).toBeChecked()
    cleanup()

    renderControl({ target: { kind: 'group', groupId: 'g1' }, name: 'Ada', groupLimit: null })
    await openPopover()
    expect(screen.getByRole('radio', { name: 'No limit' })).toBeChecked()
  })

  it('starts on Custom with the saved amount, and switching to Use group limit saves a removal', async () => {
    const { saves } = renderControl({ ownCents: 15050, groupLimit: { name: 'Engineering', cents: 20000 } })
    await openPopover()
    expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked()
    expect(screen.getByRole('textbox', { name: 'Monthly limit in dollars' })).toHaveValue('150.50')

    fireEvent.click(screen.getByRole('radio', { name: 'Use group limit ($200.00)' }))
    expect(screen.getByRole('textbox', { name: 'Monthly limit in dollars' })).toBeDisabled()
    await clickSave()

    expect(saves()).toHaveLength(1)
    expect(saves()[0]?.body).toEqual({ target: memberTarget, monthlyLimitCents: null })
  })

  it('saves the typed dollars as cents and closes', async () => {
    const { saves } = renderControl()
    await openPopover()
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    typeAmount('99.5')
    await clickSave()

    expect(saves()[0]?.body).toEqual({ target: memberTarget, monthlyLimitCents: 9950 })
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('refuses an invalid amount with an inline error and no request', async () => {
    const { saves } = renderControl()
    await openPopover()
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    typeAmount('1.234')
    expect(screen.getByRole('alert')).toHaveTextContent('Enter an amount from $0.01 to $1,000,000.00')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.submit(screen.getByRole('textbox', { name: 'Monthly limit in dollars' }))
    await flush()

    expect(saves()).toHaveLength(0)
  })

  it('discards the draft on Cancel', async () => {
    const { saves } = renderControl({ ownCents: 15000 })
    await openPopover()
    typeAmount('5')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()

    await openPopover()
    expect(screen.getByRole('textbox', { name: 'Monthly limit in dollars' })).toHaveValue('150')
    expect(saves()).toHaveLength(0)
  })

  it('keeps its phone sheet inside the panel dialog it sits in, so the dialog never pulls focus out of it', async () => {
    forceMobileViewport()
    try {
      const harness = createAdminTestHarness(() => ({ status: 204 }))
      render(
        <div role="dialog" aria-label="Member panel">
          <UsageLimitControl target={memberTarget} name="Ada" ownCents={null} />
        </div>,
        { wrapper: harness.wrapper },
      )
      await openPopover()

      const amount = screen.getByRole('textbox', { name: 'Monthly limit in dollars' })
      expect(screen.getByRole('dialog', { name: 'Member panel' })).toContainElement(amount)
    } finally {
      restoreViewport()
    }
  })

  it('shows the refusal and stays open when the save fails', async () => {
    const harness = createAdminTestHarness(() => ({ status: 404, body: { code: 'NOT_FOUND' } }))
    render(<UsageLimitControl target={memberTarget} name="Ada" ownCents={null} />, { wrapper: harness.wrapper })
    await openPopover()
    fireEvent.click(screen.getByRole('radio', { name: 'Custom' }))
    typeAmount('10')
    await clickSave()

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })
})
