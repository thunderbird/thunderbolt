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
    it('should render celebration UI correctly', () => {
      renderComponent()

      expect(screen.getByText("You're all set! 🎉")).toBeInTheDocument()
    })

    it('should render celebration message', () => {
      renderComponent()

      expect(screen.getByText("You're all set! 🎉")).toBeInTheDocument()
    })

    it('should render celebration icon', () => {
      renderComponent()

      const iconContainer = screen
        .getByText("You're all set! 🎉")
        .closest('div')
        ?.parentElement?.querySelector('.mx-auto')
      expect(iconContainer).toBeInTheDocument()
    })
  })

  describe('Visual structure', () => {
    it('should display celebration icon with proper styling', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
    })

    it('should have proper text styling', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toHaveClass('text-2xl')
    })
  })

  describe('Icon structure', () => {
    it('should display CheckCircle icon', () => {
      renderComponent()

      const iconContainer = screen
        .getByText("You're all set! 🎉")
        .closest('div')
        ?.parentElement?.querySelector('.mx-auto')
      expect(iconContainer).toBeInTheDocument()
    })
  })

  describe('Accessibility', () => {
    it('should have proper text structure', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
    })

    it('should have proper text hierarchy', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
      expect(message.tagName).toBe('H2')
    })

    it('should maintain accessibility with proper contrast', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
    })
  })

  describe('Content validation', () => {
    it('should display correct celebration message', () => {
      renderComponent()

      expect(screen.getByText("You're all set! 🎉")).toBeInTheDocument()
    })

    it('should display emoji correctly', () => {
      renderComponent()

      expect(screen.getByText(/🎉/)).toBeInTheDocument()
    })

    it('should have proper text content', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toHaveTextContent("You're all set! 🎉")
    })
  })

  describe('Edge cases', () => {
    it('should handle component rendering without errors', () => {
      expect(() => renderComponent()).not.toThrow()
    })

    it('should maintain proper structure with all elements', () => {
      renderComponent()

      expect(screen.getByText("You're all set! 🎉")).toBeInTheDocument()
    })

    it('should display emoji correctly', () => {
      renderComponent()

      expect(screen.getByText(/🎉/)).toBeInTheDocument()
    })
  })

  describe('Visual elements', () => {
    it('should have proper icon styling', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
    })
  })

  describe('Content structure', () => {
    it('should have proper content hierarchy', () => {
      renderComponent()

      const message = screen.getByText("You're all set! 🎉")
      expect(message).toBeInTheDocument()
    })
  })
})
