/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { FontStatus } from './font-status'

describe('FontStatus', () => {
  afterEach(() => {
    cleanup()
  })

  it.each([
    ['pending', 'Downloading'],
    ['failed', 'Failed'],
    ['retrying', 'Retrying'],
  ] as const)('labels %s as %s', (status, label) => {
    render(<FontStatus status={status} />)
    expect(screen.getByRole('status')).toHaveTextContent(label)
  })
})
