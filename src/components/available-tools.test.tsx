/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { AvailableTools } from './available-tools'

describe('AvailableTools', () => {
  afterEach(cleanup)

  it('lists each tool with its state in text and nothing that looks like a checkbox', () => {
    render(
      <AvailableTools
        tools={[
          { name: 'list_messages', description: 'List messages', enabled: true },
          { name: 'get_message', enabled: false },
        ]}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Available Tools/ }))
    const items = screen.getAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(within(items[0]).getByText('Available')).toBeTruthy()
    expect(within(items[1]).getByText('Not available')).toBeTruthy()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })
})
