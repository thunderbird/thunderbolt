/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { centsToNanoUsd } from '@shared/usage-limits'
import { UsageLimitMeter } from './usage-limit-meter'

const spentCents = (cents: number) => centsToNanoUsd(cents).toString()

describe('UsageLimitMeter', () => {
  afterEach(() => {
    cleanup()
  })

  it('rounds the share down so spend under the limit never reads 100%', () => {
    render(<UsageLimitMeter monthToDateNanoUsd={spentCents(19950)} limitCents={20000} />)
    expect(screen.getByText('99%')).toBeInTheDocument()
    expect(screen.queryByText('Limit reached')).not.toBeInTheDocument()
  })

  it('keeps exact shares exact', () => {
    render(<UsageLimitMeter monthToDateNanoUsd={spentCents(29)} limitCents={100} />)
    expect(screen.getByText('29%')).toBeInTheDocument()
  })

  it('says the limit is reached at the limit', () => {
    render(<UsageLimitMeter monthToDateNanoUsd={spentCents(20000)} limitCents={20000} />)
    expect(screen.getByText('Limit reached')).toBeInTheDocument()
  })
})
