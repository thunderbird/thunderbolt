/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { WaitlistRequest } from '@shared/admin-api'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test'
import { createAdminTestHarness } from '../../test-utils'
import { waitlistActions } from './member-actions'
import { waitlistEditId } from './waitlist-rules'
import { WaitlistRequestPanel } from './waitlist-request-panel'

const request: WaitlistRequest = {
  id: 'w1',
  email: 'asks@example.com',
  status: 'pending',
  createdAt: '2026-11-18T00:00:00.000Z',
}

describe('WaitlistRequestPanel', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(cleanup)

  it('shows the address and when it asked, and offers Approve and Remove in its menu', async () => {
    const harness = createAdminTestHarness(() => ({ body: {} }))
    const onApprove = mock()
    const patch = mock()
    const page = { patch }
    render(
      <WaitlistRequestPanel
        request={request}
        actions={waitlistActions(request, { page, onApprove })}
        onClose={() => {}}
      />,
      { wrapper: harness.wrapper },
    )

    expect(screen.getByRole('heading', { name: 'asks@example.com', level: 2 })).toBeInTheDocument()
    expect(screen.getByText('Waitlist request')).toBeInTheDocument()
    expect(screen.getByText('Asked')).toBeInTheDocument()

    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Approve' }))

    expect(onApprove).toHaveBeenCalledWith(request)

    fireEvent.pointerDown(screen.getByRole('button', { name: 'More' }), { button: 0, ctrlKey: false })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }))

    expect(patch).toHaveBeenCalledWith({ removeId: waitlistEditId('w1') })
  })
})
