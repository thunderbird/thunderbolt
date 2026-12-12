/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { createAdminTestHarness } from '../../test-utils'
import { OrgModelPriceFields } from './org-model-extra-fields'

describe('OrgModelPriceFields', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(cleanup)

  const renderFields = (input: string, error?: string) =>
    render(
      <OrgModelPriceFields
        idPrefix="price"
        legend="Prices"
        fields={{ input, output: '1', cacheRead: '' }}
        onChange={() => {}}
        error={error}
      />,
      { wrapper: createAdminTestHarness().wrapper },
    )

  it('says a finer price than 3 decimals cannot be stored, in place of the form’s generic error', () => {
    renderFields('0.0004', 'Enter both prices as plain numbers.')
    expect(screen.getByRole('alert')).toHaveTextContent('Use at most 3 decimal places')
    expect(screen.getByLabelText('Input price')).toHaveAttribute('aria-describedby', 'price-error')
  })

  it('leaves a valid price without an error, and any other error as the form gave it', () => {
    renderFields('0.001')
    expect(screen.queryByRole('alert')).toBeNull()
    cleanup()
    renderFields('abc', 'Enter both prices as plain numbers.')
    expect(screen.getByRole('alert')).toHaveTextContent('Enter both prices as plain numbers.')
  })
})
