/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import { FinishLockoutNotice } from './finish-lockout-notice'

describe('FinishLockoutNotice', () => {
  afterEach(() => {
    cleanup()
  })

  it('offers Finish securing while the lockout can still succeed', () => {
    const onFinish = mock()
    render(
      <FinishLockoutNotice deviceName="Laptop" isFinishing={false} isBlockedByEscrowKey={false} onFinish={onFinish} />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Finish securing after revoking Laptop' }))

    expect(onFinish).toHaveBeenCalledTimes(1)
  })

  it('withholds Finish securing and explains why when the escrow key is unusable', () => {
    render(<FinishLockoutNotice deviceName="Laptop" isFinishing={false} isBlockedByEscrowKey onFinish={mock()} />)

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('until your administrator updates the app')
  })
})
