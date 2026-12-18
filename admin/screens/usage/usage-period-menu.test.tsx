/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { getFormatters } from '@/i18n/format'
import { getClock } from '@/testing-library'
import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import type { UsagePeriod } from '../../api/usage-url'
import { UsagePeriodMenu } from './usage-period-menu'

const noop = () => {}
const now = new Date(2026, 11, 16, 15, 30)
const { dateRange } = getFormatters('en')

const renderMenu = (
  filters: { from?: string; to?: string },
  period: UsagePeriod | 'custom',
  onChange: (period: UsagePeriod) => void = noop,
) => render(<UsagePeriodMenu filters={filters} period={period} onChange={onChange} onCustom={noop} />)

const openMenu = () => fireEvent.pointerDown(screen.getByRole('button'), { button: 0, ctrlKey: false })

describe('UsagePeriodMenu', () => {
  beforeEach(() => {
    getClock().setSystemTime(now)
  })
  afterEach(() => {
    cleanup()
  })

  it('names the active preset in the button, with its range beside it', () => {
    renderMenu({}, 'last30Days')
    const button = screen.getByRole('button')
    expect(button).toHaveTextContent('Last 30 days')
    expect(button).toHaveTextContent(dateRange(new Date(2026, 10, 16, 15, 30), now))
  })

  it('shows only the range for a custom period', () => {
    const from = new Date(2026, 10, 1)
    const to = new Date(2026, 10, 30, 23, 59, 59)
    renderMenu({ from: from.toISOString(), to: to.toISOString() }, 'custom')
    const button = screen.getByRole('button')
    expect(button).toHaveTextContent(dateRange(from, to))
    expect(button).not.toHaveTextContent('Last 30 days')
    expect(button).not.toHaveTextContent('Custom range')
  })

  it('names and checks the preset it is given when another shares its range', async () => {
    getClock().setSystemTime(new Date(2027, 0, 10, 9))
    renderMenu({ from: new Date(2027, 0, 1).toISOString() }, 'yearToDate')
    expect(screen.getByRole('button')).toHaveTextContent('Year to date')
    expect(screen.getByRole('button')).not.toHaveTextContent('Month to date')

    openMenu()
    expect(await screen.findByRole('menuitemradio', { name: /Year to date/ })).toHaveAttribute('aria-checked', 'true')
    expect(screen.getByRole('menuitemradio', { name: /Month to date/ })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('menuitemradio', { name: /Quarter to date/ })).toHaveAttribute('aria-checked', 'false')
  })

  it('hands the picked preset to the page', async () => {
    const onChange = mock(noop)
    renderMenu({}, 'last30Days', onChange)
    openMenu()
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Year to date/ }))
    expect(onChange).toHaveBeenCalledWith('yearToDate')
  })

  it('offers the custom range as the last item', async () => {
    renderMenu({}, 'last30Days')
    openMenu()
    const items = await screen.findAllByRole('menuitemradio')
    expect(items.at(-1)).toHaveTextContent('Custom range…')
    expect(screen.getByRole('separator')).toBeInTheDocument()
  })
})
