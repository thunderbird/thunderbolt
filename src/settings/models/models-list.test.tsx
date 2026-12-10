/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { MemoryRouter } from 'react-router'
import { ModelsList, type ModelsListRow } from './models-list'

const row: ModelsListRow = {
  id: 'model-1',
  name: 'Team model',
  model: 'upstream-id',
  enabled: 1,
  isSystem: 0,
  isConfidential: 0,
  provider: 'openai',
  connectionName: null,
  apiKey: null,
  oauthProvider: null,
}

const noop = () => {}

const renderList = (props: Partial<Parameters<typeof ModelsList>[0]>) =>
  render(
    <MemoryRouter>
      <ModelsList
        models={[]}
        activeModelId={null}
        onSelect={noop}
        onToggle={noop}
        onEdit={noop}
        onRemove={noop}
        {...props}
      />
    </MemoryRouter>,
  )

describe('ModelsList', () => {
  afterEach(cleanup)

  it('offers adding a model from the empty state only when it can', () => {
    renderList({ onAdd: noop })
    expect(screen.getByRole('button', { name: 'Add Model' })).toBeTruthy()
    cleanup()
    renderList({ emptyDescription: 'Add models on your connections.' })
    expect(screen.getByText('No models yet')).toBeTruthy()
    expect(screen.getByText('Add models on your connections.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add Model' })).toBeNull()
  })

  it('shows no description in the empty state for null', () => {
    renderList({ onAdd: noop })
    expect(screen.getByText('Get started by adding your first AI model.')).toBeTruthy()
    cleanup()
    renderList({ onAdd: noop, emptyDescription: null })
    expect(screen.queryByText('Get started by adding your first AI model.')).toBeNull()
  })

  it('shows no empty state until the rows are loaded', () => {
    renderList({ isLoaded: false, onAdd: noop })
    expect(screen.queryByText('No models yet')).toBeNull()
  })

  it('renders a row with the caller’s leading icon and subtitle, and without the key warning', () => {
    const { container: withWarning } = renderList({ models: [row] })
    expect(withWarning.querySelector('.text-warning')).not.toBeNull()
    cleanup()
    const { container } = renderList({
      models: [row],
      renderLeading: () => <span data-testid="org-leading" />,
      getSubtitle: () => 'Team connection',
      showKeyWarning: false,
    })
    expect(screen.getByTestId('org-leading')).toBeTruthy()
    expect(screen.getByText('Team connection')).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Disable Team model' })).toBeTruthy()
    expect(container.querySelector('.text-warning')).toBeNull()
  })

  it('lists org models read-only under Organization, and shows no empty state for them alone', () => {
    const orgRow = { ...row, id: 'org:team', name: 'Org model', provider: 'thunderbolt' as const }
    renderList({ orgModels: [orgRow], onAdd: noop })
    expect(screen.getByRole('button', { name: 'Open Org model' })).toBeTruthy()
    expect(screen.getAllByText('Organization')).toHaveLength(2)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByText('No models yet')).toBeNull()
    cleanup()
    renderList({ models: [row] })
    expect(screen.queryByText('Organization')).toBeNull()
  })
})
