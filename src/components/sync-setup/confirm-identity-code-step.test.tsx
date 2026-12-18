/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { render, screen } from '@testing-library/react'
import { describe, expect, it, mock } from 'bun:test'
import { ConfirmIdentityCodeStep } from './confirm-identity-code-step'

describe('OTP resend controls', () => {
  it.each(['modal', 'wizard'] as const)(
    'disables code entry and verification during resend in the %s layout',
    (variant) => {
      const props = {
        email: 'test@example.com',
        otp: '12345678',
        errorMessage: '',
        isLocalhost: false,
        variant,
        onOtpChange: mock(),
        onOtpComplete: mock(),
        onResend: async () => false,
        onCancel: mock(),
      }
      const { rerender } = render(<ConfirmIdentityCodeStep {...props} status="resending" />)
      expect(screen.getByRole('textbox', { name: 'Verification code' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Resend Email' })).toBeDisabled()
      if (variant !== 'modal') {
        expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled()
      } else {
        expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
      }
      if (variant === 'wizard') {
        expect(screen.getByRole('button', { name: 'Go back' })).toBeDisabled()
      }
      rerender(<ConfirmIdentityCodeStep {...props} status="sent" otp="" errorMessage="Try again later" />)
      expect(screen.getByRole('textbox', { name: 'Verification code' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Resend Email' })).toBeEnabled()
      expect(screen.getByText('Try again later')).toBeInTheDocument()
    },
  )
})
