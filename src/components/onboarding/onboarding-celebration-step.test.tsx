/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { render, screen } from '@testing-library/react'
import { describe, it, beforeAll, afterAll, beforeEach, expect } from 'bun:test'
import '@testing-library/jest-dom'
import { OnboardingCelebrationStep } from './onboarding-celebration-step'
import { createQueryTestWrapper } from '@/test-utils/react-query'
import { setupTestDatabase, resetTestDatabase, teardownTestDatabase } from '@/dal/test-utils'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

describe('OnboardingCelebrationStep', () => {
  beforeEach(async () => {
    // Reset database before each test to prevent pollution from randomized test order
    await resetTestDatabase()
  })

  const renderComponent = () => {
    return render(<OnboardingCelebrationStep donation={{ enabled: true, onChange: () => {}, disabled: false }} />, {
      wrapper: createQueryTestWrapper(),
    })
  }

  describe('donation choice', () => {
    it('shows the donation switch when given a donation control', () => {
      renderComponent()

      expect(screen.getByRole('switch', { name: 'Donate anonymous usage data' })).toBeChecked()
      expect(screen.getByText(/Help make .+ better\./)).toBeInTheDocument()
    })

    it('hides the donation choice without a donation control', () => {
      render(<OnboardingCelebrationStep />, { wrapper: createQueryTestWrapper() })

      expect(screen.getByText("You're all set! 🎉")).toBeInTheDocument()
      expect(screen.queryByRole('switch')).not.toBeInTheDocument()
      expect(screen.queryByText(/Help make/)).not.toBeInTheDocument()
    })
  })

  describe('UI rendering', () => {
    it('should render celebration icon', () => {
      renderComponent()

      const iconContainer = screen
        .getByText("You're all set! 🎉")
        .closest('div')
        ?.parentElement?.querySelector('.mx-auto')
      expect(iconContainer).toBeInTheDocument()
    })
  })

  describe('Accessibility', () => {
    it('should have proper text hierarchy', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
      expect(message.tagName).toBe('H2')
    })
  })
})
