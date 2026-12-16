/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { MemoryRouter } from 'react-router'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { requestSignInModal, takePendingSignInRequest } from '@/hooks/use-credential-events'
import { createMockAuthClient } from '@/test-utils/auth-client'
import { createTestProvider } from '@/test-utils/test-provider'
import { getClock } from '@/testing-library'
import { SignInModalProvider, useSignInModal } from './sign-in-modal-context'

const Probe = () => <p>{useSignInModal().isSignInModalOpen ? 'sign-in open' : 'sign-in closed'}</p>

const renderProvider = () => {
  const TestProvider = createTestProvider({ authClient: createMockAuthClient({ session: null }) })
  return render(
    <MemoryRouter>
      <TestProvider>
        <SignInModalProvider>
          <Probe />
        </SignInModalProvider>
      </TestProvider>
    </MemoryRouter>,
  )
}

describe('SignInModalProvider', () => {
  beforeAll(async () => {
    await setupTestDatabase()
  })

  afterAll(async () => {
    await teardownTestDatabase()
  })

  afterEach(cleanup)

  it('opens for a sign-in request made before it mounted', async () => {
    // The credentials listener runs above the gate that mounts this provider, so it can ask first.
    requestSignInModal()

    renderProvider()
    await act(async () => getClock().runAllAsync())

    expect(screen.getByText('sign-in open')).toBeInTheDocument()
    expect(takePendingSignInRequest()).toBe(false)
  })

  it('stays closed when nothing asked for sign-in', async () => {
    renderProvider()
    await act(async () => getClock().runAllAsync())

    expect(screen.getByText('sign-in closed')).toBeInTheDocument()
  })

  it('opens for a request made while mounted, without leaving one to replay', async () => {
    renderProvider()
    await act(async () => getClock().runAllAsync())

    act(() => requestSignInModal())

    expect(screen.getByText('sign-in open')).toBeInTheDocument()
    expect(takePendingSignInRequest()).toBe(false)
  })
})
