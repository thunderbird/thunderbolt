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
    render(<UsageLimitMeter spentNanoUsd={spentCents(19950)} limitCents={20000} />)
    expect(screen.getByText('99%')).toBeInTheDocument()
    expect(screen.queryByText('Limit reached')).not.toBeInTheDocument()
  })

  it('keeps exact shares exact', () => {
    render(<UsageLimitMeter spentNanoUsd={spentCents(29)} limitCents={100} />)
    expect(screen.getByText('29%')).toBeInTheDocument()
  })

  it('says the limit is reached at the limit', () => {
    render(<UsageLimitMeter spentNanoUsd={spentCents(20000)} limitCents={20000} />)
    expect(screen.getByText('Limit reached')).toHaveClass('text-destructive')
    expect(screen.queryByText('100%')).not.toBeInTheDocument()
  })

  it('measures the month, without a label, when no period is given', () => {
    render(<UsageLimitMeter spentNanoUsd={spentCents(29)} limitCents={100} />)
    expect(screen.getByRole('progressbar', { name: 'Monthly limit used' })).toBeInTheDocument()
    expect(screen.queryByText('This month')).not.toBeInTheDocument()
  })

  it('names its period beside the amounts and on the bar', () => {
    render(<UsageLimitMeter period="fiveHour" spentNanoUsd={spentCents(1260)} limitCents={1500} />)
    expect(screen.getByText('Last 5 hours')).toBeInTheDocument()
    expect(screen.getByText('$12.60 of $15')).toBeInTheDocument()
    expect(screen.getByText('84%')).toHaveClass('text-warning')
    expect(screen.getByRole('progressbar', { name: '5-hour limit used' })).toBeInTheDocument()
  })
})
