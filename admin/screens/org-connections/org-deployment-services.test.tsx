/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgDeploymentAgent } from '@shared/org-agents'
import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, type FakeReply, flush } from '../../test-utils'
import { OrgDeploymentServices } from './org-deployment-services'

const hr: OrgDeploymentAgent = {
  id: 'hr-docs',
  name: 'HR Docs',
  description: 'Answers from the HR handbook.',
  enabled: true,
  allowedByEnv: true,
}
const legal: OrgDeploymentAgent = { id: 'legal', name: 'Legal', description: null, enabled: false, allowedByEnv: false }

/** The section under a sibling the panel always shows, so an absence is checked against a rendered panel. */
const renderServices = async (reply: () => FakeReply | Promise<FakeReply>) => {
  const harness = createAdminTestHarness(() => reply())
  render(
    <>
      <p>Panel</p>
      <OrgDeploymentServices />
    </>,
    { wrapper: harness.wrapper },
  )
  await flush()
  expect(screen.getByText('Panel')).toBeInTheDocument()
}

describe('OrgDeploymentServices', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('renders nothing while the list loads, so no switch shows a state it does not know', async () => {
    await renderServices(() => new Promise<FakeReply>(() => {}))
    expect(screen.queryByText('Services')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('says the deployment has none when the list is empty', async () => {
    await renderServices(() => ({ body: { items: [] } }))
    expect(screen.getByText('Services')).toBeInTheDocument()
    expect(screen.getByText('This deployment has no services.')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('shows each service with its switch and description', async () => {
    await renderServices(() => ({ body: { items: [hr, legal] } }))
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByText('Answers from the HR handbook.')).toBeInTheDocument()
    expect(screen.queryByText('This deployment has no services.')).not.toBeInTheDocument()
  })

  it('marks only the service ENABLED_AGENTS hides, with its switch off and locked even when turned on', async () => {
    const hiddenOn = { ...legal, enabled: true }
    await renderServices(() => ({ body: { items: [hr, hiddenOn] } }))
    const notes = screen.getAllByText(/Hidden by the deployment's/)
    expect(notes).toHaveLength(1)
    expect(notes[0].closest('li')).toHaveTextContent('Legal')
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeEnabled()
  })
})
