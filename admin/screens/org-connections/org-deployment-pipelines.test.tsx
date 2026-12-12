/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgDeploymentAgent } from '@shared/org-agents'
import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, type FakeReply, flush } from '../../test-utils'
import { OrgDeploymentPipelines } from './org-deployment-pipelines'

const hr: OrgDeploymentAgent = {
  id: 'hr-docs',
  name: 'HR Docs',
  description: 'Answers from the HR handbook.',
  enabled: true,
  allowedByEnv: true,
  prices: null,
}
const legal: OrgDeploymentAgent = {
  id: 'legal',
  name: 'Legal',
  description: null,
  enabled: false,
  allowedByEnv: false,
  prices: null,
}

/** The section under a sibling the panel always shows, so an absence is checked against a rendered panel. */
const renderPipelines = async (reply: () => FakeReply | Promise<FakeReply>) => {
  const harness = createAdminTestHarness(() => reply())
  render(
    <>
      <p>Panel</p>
      <OrgDeploymentPipelines />
    </>,
    { wrapper: harness.wrapper },
  )
  await flush()
  expect(screen.getByText('Panel')).toBeInTheDocument()
}

describe('OrgDeploymentPipelines', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('renders nothing while the list loads, so no switch shows a state it does not know', async () => {
    await renderPipelines(() => new Promise<FakeReply>(() => {}))
    expect(screen.queryByText('Pipelines')).not.toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('says the deployment has none when the list is empty', async () => {
    await renderPipelines(() => ({ body: { items: [] } }))
    expect(screen.getByText('Pipelines')).toBeInTheDocument()
    expect(screen.getByText('This deployment has no pipelines.')).toBeInTheDocument()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('shows each pipeline with its switch and description', async () => {
    await renderPipelines(() => ({ body: { items: [hr, legal] } }))
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByText('Answers from the HR handbook.')).toBeInTheDocument()
    expect(screen.queryByText('This deployment has no pipelines.')).not.toBeInTheDocument()
  })

  it('marks only the pipeline ENABLED_AGENTS hides, with its switch off and locked even when turned on', async () => {
    const hiddenOn = { ...legal, enabled: true }
    await renderPipelines(() => ({ body: { items: [hr, hiddenOn] } }))
    const notes = screen.getAllByText(/Hidden by the deployment's/)
    expect(notes).toHaveLength(1)
    expect(notes[0].closest('li')).toHaveTextContent('Legal')
    expect(screen.getByRole('switch', { name: 'Legal' })).not.toBeChecked()
    expect(screen.getByRole('switch', { name: 'Legal' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'HR Docs' })).toBeEnabled()
  })
})
