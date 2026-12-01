/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import type { OrgCatalogModel } from '@shared/org-catalog-models'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness, type FakeReply, flush } from '../../test-utils'
import { CatalogModelsSection } from './catalog-models-section'

const opus: OrgCatalogModel = {
  slug: 'opus-5-5',
  name: 'Opus 5.5',
  description: 'Top-tier Anthropic reasoning',
  transport: 'direct',
  provider: 'anthropic',
  enabled: true,
  connection: { id: 'conn-anthropic', enabled: true },
}
const glm: OrgCatalogModel = {
  slug: 'glm-5-3',
  name: 'GLM 5.3',
  description: null,
  transport: 'tinfoil',
  provider: 'tinfoil',
  enabled: false,
  connection: null,
}

const renderSection = (list: () => FakeReply | Promise<FakeReply> = () => ({ body: { items: [opus, glm] } })) => {
  const harness = createAdminTestHarness((request) => {
    if (request.method === 'GET') {
      return list()
    }
    return { body: { ...opus, ...(request.body as object) } }
  })
  render(<CatalogModelsSection />, { wrapper: harness.wrapper })
  return harness
}

describe('CatalogModelsSection', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  it('renders no switch before the list arrives, so none flashes on', async () => {
    const pending = Promise.withResolvers<FakeReply>()
    renderSection(() => pending.promise)
    await flush()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    expect(screen.queryByText('Built-in models')).not.toBeInTheDocument()
    pending.resolve({ body: { items: [opus, glm] } })
    await flush()
    expect(screen.getByRole('switch', { name: 'Opus 5.5' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'GLM 5.3' })).not.toBeChecked()
  })

  it('says which connection a model needs when it is missing or off', async () => {
    renderSection()
    await flush()
    expect(screen.getByText("Turned off for everyone, including people who aren't members.")).toBeInTheDocument()
    expect(screen.getByText('Needs the Tinfoil connection.')).toBeInTheDocument()
    expect(screen.queryByText('Needs the Anthropic connection.')).not.toBeInTheDocument()
  })

  it('switches a model off for everyone', async () => {
    const harness = renderSection()
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Opus 5.5' }))
    await flush()
    expect(harness.requests.filter((request) => request.method !== 'GET')).toEqual([
      expect.objectContaining({ method: 'PATCH', path: 'admin/catalog-models/opus-5-5', body: { enabled: false } }),
    ])
  })
})
