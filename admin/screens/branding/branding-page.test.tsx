/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useConfigStore } from '@/api/config-store'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import type { BrandingResponse } from '@shared/admin-api'
import { getClock } from '@/testing-library'
import { createAdminTestHarness, flush } from '../../test-utils'
import { BrandingPage } from './branding-page'

const emptyBranding: BrandingResponse = { branding: {}, fontStatus: {} }

const renderPage = async (response: BrandingResponse = emptyBranding, status = 200) => {
  const harness = createAdminTestHarness(() => ({ status, body: response }))
  render(<BrandingPage />, { wrapper: harness.wrapper })
  await flush()
  return harness
}

describe('BrandingPage', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
    useConfigStore.getState().setBrandingPreview(undefined)
  })

  it('lays out every section under the page title', async () => {
    await renderPage()
    expect(screen.getByRole('heading', { level: 1, name: 'Branding' })).toBeInTheDocument()
    for (const title of ['Identity', 'Appearance', 'Colors', 'Typography', 'Shadows', 'Links']) {
      expect(screen.getByRole('heading', { level: 3, name: title })).toBeInTheDocument()
    }
  })

  it('shows a skeleton while loading and the error when the read fails', async () => {
    const harness = createAdminTestHarness(() => ({ status: 500, body: { code: 'SERVER_ERROR', message: 'Boom' } }))
    const { container } = render(<BrandingPage />, { wrapper: harness.wrapper })
    expect(screen.queryByRole('heading', { level: 3, name: 'Identity' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull()
    await flush()
    expect(screen.queryByRole('heading', { level: 3, name: 'Identity' })).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong. Try again.')
    expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })

  it('loads the saved values and offers Reset only for sections holding values', async () => {
    await renderPage({ branding: { appName: 'Acme' }, fontStatus: {} })
    expect(screen.getByLabelText('App name')).toHaveValue('Acme')
    expect(screen.getAllByRole('button', { name: /^Reset (?!all)/ })).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Reset all' })).toBeEnabled()
  })

  it('enables Save and Discard only once something changed', async () => {
    await renderPage({ branding: { appName: 'Acme' }, fontStatus: {} })
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('App name'), { target: { value: 'Globex' } })
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    expect(screen.getByLabelText('App name')).toHaveValue('Acme')
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
  })

  it('shows the font status of a family still downloading', async () => {
    // A pending font is polled, so the clock is stepped rather than run dry.
    const harness = createAdminTestHarness(() => ({
      body: {
        branding: { cssVars: { theme: { 'font-sans': '"Inter", sans-serif' } } },
        fontStatus: { Inter: 'pending' },
      },
    }))
    render(<BrandingPage />, { wrapper: harness.wrapper })
    await act(async () => {
      await getClock().tickAsync(100)
    })
    expect(screen.getByText(/downloading/i)).toBeInTheDocument()
  })

  it('shows an invalid color inline and disables Save', async () => {
    await renderPage()
    fireEvent.change(screen.getByLabelText('Primary'), { target: { value: 'nope' } })
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled()
    expect(document.querySelector('[aria-invalid="true"]')).not.toBeNull()
  })

  it('confirms before resetting everything', async () => {
    await renderPage({ branding: { appName: 'Acme' }, fontStatus: {} })
    fireEvent.click(screen.getByRole('button', { name: 'Reset all' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByText('Reset all branding?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('previews the draft app name while editing', async () => {
    await renderPage({ branding: { appName: 'Acme' }, fontStatus: {} })
    await act(async () => {
      fireEvent.change(screen.getByLabelText('App name'), { target: { value: 'Globex' } })
    })
    expect(useConfigStore.getState().brandingPreview?.branding.appName).toBe('Globex')
  })

  for (const family of ['constructor', '__proto__', 'toString']) {
    it(`renders when a font family is named "${family}"`, async () => {
      // A parsed body, as the server sends it: `__proto__` must stay an own value, not a prototype.
      const body: BrandingResponse = JSON.parse(
        JSON.stringify({ branding: { cssVars: { theme: { 'font-sans': family } } }, fontStatus: {} }),
      )
      await renderPage(body)
      expect(screen.getByRole('heading', { level: 1, name: 'Branding' })).toBeInTheDocument()
    })
  }
})
