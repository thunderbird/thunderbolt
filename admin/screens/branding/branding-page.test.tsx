/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness } from '../../test-utils'
import { BrandingPage } from './branding-page'

const renderPage = () => {
  const harness = createAdminTestHarness(() => ({ body: { items: [] } }))
  render(<BrandingPage />, { wrapper: harness.wrapper })
}

describe('BrandingPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('lays out every section under the page title', () => {
    renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'Branding' })).toBeInTheDocument()
    for (const title of ['Identity', 'Appearance', 'Colors', 'Typography', 'Shadows', 'Links']) {
      expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
    }
    expect(screen.getAllByRole('button', { name: 'Reset' })).toHaveLength(6)
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })

  it('folds the less common colors away by group', () => {
    renderPage()
    expect(screen.queryByRole('heading', { name: 'Sidebar' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'All colors · 32' }))
    for (const group of ['Surfaces and text', 'Sidebar', 'Charts', 'Status']) {
      expect(screen.getByRole('heading', { level: 2, name: group })).toBeInTheDocument()
    }
  })

  it('confirms before resetting everything', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('Reset all branding?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})
