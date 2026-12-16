/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, renderHook } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { adminQueryKeys } from '../../api/query-keys'
import { createAdminTestHarness, flush } from '../../test-utils'
import { useInvitePanelState } from './use-invite-panel-state'

const invitation = { id: 'inv-1', email: 'new@example.com', status: 'pending' }

describe('useInvitePanelState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)

  describe('an invitation being sent', () => {
    const runInvite = async (leaveBeforeFinish: boolean) => {
      const harness = createAdminTestHarness(() => ({ body: invitation }))
      const invalidated = spyOn(harness.queryClient, 'invalidateQueries')
      const onInvited = mock()
      const { result, unmount } = renderHook(() => useInvitePanelState(onInvited), { wrapper: harness.wrapper })
      act(() => result.current.setEmail('new@example.com'))
      act(() => result.current.invite())
      if (leaveBeforeFinish) {
        unmount()
      }
      await flush()
      return { onInvited, invalidated }
    }

    it('selects the invitation while the panel is open', async () => {
      const { onInvited } = await runInvite(false)
      expect(onInvited).toHaveBeenCalledWith(invitation)
    })

    it('does not select it after the admin left the panel, but still refreshes the list', async () => {
      const { onInvited, invalidated } = await runInvite(true)
      expect(onInvited).not.toHaveBeenCalled()
      expect(invalidated).toHaveBeenCalledWith({ queryKey: adminQueryKeys.invitations.all })
    })
  })
})
