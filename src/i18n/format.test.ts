/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import type { AppLocale } from '@shared/i18n/locales'
import { fileSizeIn, getFormatters, toDate } from './format'

const now = new Date('2026-08-26T12:00:00Z')
const offsetBy = (ms: number): string => new Date(now.getTime() + ms).toISOString()

const second = 1000
const minute = 60 * second
const hour = 60 * minute
const day = 24 * hour

describe('percent', () => {
  test('formats fractions and rounds consistently through the locale formatter', () => {
    for (const locale of ['en', 'de', 'ja'] as const) {
      expect(getFormatters(locale).percent(0.8)).toContain(getFormatters(locale).number(80))
      expect(getFormatters(locale).percent(0.804)).toBe(getFormatters(locale).percent(0.8))
    }
  })
})

/** The digits of a formatted amount, without its sign, separators or spaces. */
const digitsOf = (text: string) => text.replace(/\D/g, '')

/** The locale's decimal separator, read from `Intl` rather than written out. */
const decimalSeparatorOf = (locale: AppLocale) =>
  new Intl.NumberFormat(locale).formatToParts(1.5).find((part) => part.type === 'decimal')?.value

const moneyLocales = ['en', 'de', 'fr', 'es', 'pt-BR', 'ja'] as const

describe('centsUsd', () => {
  test('prints a whole-dollar amount without cents', () => {
    for (const locale of ['en', 'de'] as const) {
      const formatters = getFormatters(locale)
      expect(digitsOf(formatters.centsUsd(20000))).toBe('200')
      expect(digitsOf(formatters.centsUsd(0))).toBe('0')
      expect(digitsOf(formatters.centsUsd(10_000_000))).toBe('100000')
      expect(formatters.centsUsd(10_000_000)).not.toContain(decimalSeparatorOf(locale))
    }
  })

  test('keeps two decimals for an amount with cents, as a cost prints them', () => {
    for (const locale of ['en', 'de'] as const) {
      const formatters = getFormatters(locale)
      expect(formatters.centsUsd(9240)).toBe(formatters.nanoUsd('92400000000'))
      expect(formatters.centsUsd(1)).toBe(formatters.nanoUsd('10000000'))
      expect(digitsOf(formatters.centsUsd(9240))).toBe('9240')
    }
  })
})

describe('centsAmount', () => {
  test("writes the amount bare and ungrouped, with the locale's decimal separator", () => {
    for (const locale of moneyLocales) {
      const formatters = getFormatters(locale)
      const separator = decimalSeparatorOf(locale)
      expect(formatters.centsAmount(20000)).toBe('200')
      expect(formatters.centsAmount(100_000_000)).toBe('1000000')
      expect(formatters.centsAmount(9240)).toBe(`92${separator}40`)
      expect(formatters.centsAmount(5)).toBe(`0${separator}05`)
    }
  })
})

describe('usdSymbol', () => {
  test('goes before the number in English and after it in German', () => {
    expect(getFormatters('en').usdSymbol.before).toBe(true)
    expect(getFormatters('de').usdSymbol.before).toBe(false)
  })

  test('is the sign an amount prints, on the side it prints it', () => {
    for (const locale of moneyLocales) {
      const formatters = getFormatters(locale)
      const { symbol, before } = formatters.usdSymbol
      const amount = formatters.centsUsd(500)
      expect(amount).toContain(symbol)
      expect(amount.indexOf(symbol) < amount.indexOf('5')).toBe(before)
    }
  })
})

describe('nanoUsd', () => {
  const en = getFormatters('en')

  test('shows a small cost to four decimals, whole cents to two', () => {
    expect(en.nanoUsd('9399500')).toBe('$0.0094')
    expect(en.nanoUsd('1500000000')).toBe('$1.50')
    expect(en.nanoUsd('0')).toBe('$0.00')
  })

  test('formats a cost beyond what a whole number of nano-dollars holds in a double', () => {
    expect(en.nanoUsd('123456789012345678')).toBe('$123,456,789.0123')
  })

  test('rounds the exact decimal, not a double of it', () => {
    // 9,007,199.254749999 dollars: a double rounds the fifth decimal up and reads $9,007,199.2548.
    expect(en.nanoUsd('9007199254749999')).toBe('$9,007,199.2547')
    expect(en.nanoUsd('9007199254750000')).toBe('$9,007,199.2548')
  })

  test('shows a positive cost below the four-decimal precision as a nonzero amount', () => {
    expect(en.nanoUsd('1')).toBe('$0.000000001')
    expect(en.nanoUsd('49999')).toBe('$0.00005')
    expect(en.nanoUsd('1000')).toBe('$0.000001')
  })

  test('keeps two significant digits up to $0.0001, so nearby amounts there do not share a label', () => {
    expect(en.nanoUsd('50000')).toBe('$0.00005')
    expect(en.nanoUsd('75000')).toBe('$0.000075')
    expect(en.nanoUsd('100000')).toBe('$0.0001')
    const gridlines = ['20000', '40000', '60000', '80000', '100000'].map(en.nanoUsd)
    expect(new Set(gridlines).size).toBe(gridlines.length)
  })

  test('follows the locale separators', () => {
    expect(getFormatters('de').nanoUsd('9399500')).toContain('0,0094')
  })
})

describe('nanoUsdFixed', () => {
  const en = getFormatters('en')

  test('prints exactly the decimals asked for', () => {
    expect(en.nanoUsdFixed('150000', 5)).toBe('$0.00015')
    expect(en.nanoUsdFixed('0', 5)).toBe('$0.00000')
    expect(en.nanoUsdFixed('25000000000', 0)).toBe('$25')
    expect(en.nanoUsdFixed('1', 9)).toBe('$0.000000001')
  })

  test('keeps amounts apart that four decimals print alike', () => {
    expect(en.nanoUsd('150000')).toBe(en.nanoUsd('200000'))
    expect(en.nanoUsdFixed('150000', 5)).not.toBe(en.nanoUsdFixed('200000', 5))
  })

  test('formats the exact decimal, not a double of it', () => {
    expect(en.nanoUsdFixed('123456789012345678', 9)).toBe('$123,456,789.012345678')
  })

  test('follows the locale separators', () => {
    expect(getFormatters('de').nanoUsdFixed('150000', 5)).toContain('0,00015')
  })
})

describe('toDate', () => {
  test('parses a bare YYYY-MM-DD as local midnight', () => {
    const parsed = toDate('2026-08-26')
    expect(parsed.getFullYear()).toBe(2026)
    expect(parsed.getMonth()).toBe(7)
    expect(parsed.getDate()).toBe(26)
    expect(parsed.getHours()).toBe(0)
  })

  test('parses an ISO timestamp, epoch ms, and Date alike', () => {
    const expected = new Date('2026-08-26T12:00:00Z').getTime()
    expect(toDate('2026-08-26T12:00:00Z').getTime()).toBe(expected)
    expect(toDate(expected).getTime()).toBe(expected)
    expect(toDate(new Date(expected)).getTime()).toBe(expected)
  })
})

describe('relativeTime', () => {
  const en = getFormatters('en')

  test('collapses sub-second deltas to the present', () => {
    expect(en.relativeTime(offsetBy(-400), now)).toBe('now')
    expect(en.relativeTime(now, now)).toBe('now')
  })

  test('picks the largest unit the delta clears', () => {
    expect(en.relativeTime(offsetBy(-30 * second), now)).toBe('30 seconds ago')
    expect(en.relativeTime(offsetBy(-5 * minute), now)).toBe('5 minutes ago')
    expect(en.relativeTime(offsetBy(-3 * hour), now)).toBe('3 hours ago')
    expect(en.relativeTime(offsetBy(-3 * day), now)).toBe('3 days ago')
    expect(en.relativeTime(offsetBy(-10 * day), now)).toBe('last week')
    expect(en.relativeTime(offsetBy(-60 * day), now)).toBe('2 months ago')
    expect(en.relativeTime(offsetBy(-400 * day), now)).toBe('last year')
  })

  test('rounds past and future symmetrically', () => {
    expect(en.relativeTime(offsetBy(-90 * minute), now)).toBe('2 hours ago')
    expect(en.relativeTime(offsetBy(90 * minute), now)).toBe('in 2 hours')
  })

  // Rounding used to overflow the band it was chosen in, so a delta just short
  // of the next unit printed "60 minutes ago" instead of "an hour ago".
  test('steps up when rounding fills the next unit', () => {
    // `numeric: 'auto'` only carries idiomatic phrasing from `day` upward, so
    // the win here is "1 hour ago" over "60 minutes ago", not "an hour ago".
    expect(en.relativeTime(offsetBy(-59.5 * minute), now)).toBe('1 hour ago')
    expect(en.relativeTime(offsetBy(-23.6 * hour), now)).toBe('yesterday')
    expect(en.relativeTime(offsetBy(23.6 * hour), now)).toBe('tomorrow')
    expect(en.relativeTime(offsetBy(-6.6 * day), now)).toBe('last week')
    expect(en.relativeTime(offsetBy(-3.6 * 7 * day), now)).toBe('last month')
    expect(en.relativeTime(offsetBy(-364 * day), now)).toBe('last year')
  })

  test('uses CLDR phrasing rather than a literal count', () => {
    expect(en.relativeTime(offsetBy(-26 * hour), now)).toBe('yesterday')
    expect(en.relativeTime(offsetBy(26 * hour), now)).toBe('tomorrow')
  })

  test('translates the whole phrase, not just the number', () => {
    expect(getFormatters('de').relativeTime(offsetBy(-3 * hour), now)).toBe('vor 3 Stunden')
    expect(getFormatters('pt-BR').relativeTime(offsetBy(-3 * hour), now)).toBe('há 3 horas')
    expect(getFormatters('ja').relativeTime(offsetBy(-3 * hour), now)).toBe('3 時間前')
  })
})

describe('numbers', () => {
  test('abbreviates in English', () => {
    expect(getFormatters('en').compactNumber(256_000)).toBe('256K')
    expect(getFormatters('en').compactNumber(1_500_000)).toBe('1.5M')
  })

  // German short-form compact has no abbreviation below a million, so the
  // indicator that reads "256K" in English reads "256.000" here.
  test('follows each locale on abbreviation and separators', () => {
    expect(getFormatters('de').compactNumber(256_000)).toBe('256.000')
    // \u00A0 is CLDR's own separator here, not a plain space.
    expect(getFormatters('de').compactNumber(1_500_000)).toBe('1,5\u00A0Mio.')
    expect(getFormatters('ja').compactNumber(256_000)).toBe('25.6万')
  })

  test('groups full numbers per locale', () => {
    expect(getFormatters('en').number(1_234_567)).toBe('1,234,567')
    expect(getFormatters('de').number(1_234_567)).toBe('1.234.567')
  })

  test('keeps positions ungrouped in every locale', () => {
    expect(getFormatters('en').ungroupedInteger(5000)).toBe('5000')
    expect(getFormatters('de').ungroupedInteger(5000)).toBe('5000')
    expect(getFormatters('ja').ungroupedInteger(5000)).toBe('5000')
  })
})

describe('duration', () => {
  test('stays in milliseconds below a second', () => {
    expect(getFormatters('en').duration(800)).toBe('800ms')
    expect(getFormatters('en').duration(999)).toBe('999ms')
  })

  // A duration is a stopwatch reading, not a quantity — the old `formatDuration`
  // never grouped, and 999.6ms must promote rather than print "1000ms".
  test('never groups digits, and promotes at the rounding boundary', () => {
    expect(getFormatters('en').duration(3_600_000)).toBe('3600.0s')
    expect(getFormatters('de').duration(3_600_000)).toBe('3600,0s')
    expect(getFormatters('en').duration(999.6)).toBe('1.0s')
    expect(getFormatters('en').duration(999)).toBe('999ms')
  })

  test('switches to seconds at a second', () => {
    expect(getFormatters('en').duration(1000)).toBe('1.0s')
    expect(getFormatters('en').duration(2500)).toBe('2.5s')
  })

  // Only the number is localized. The unit is our own SI symbol precisely so
  // this assertion is stable: CLDR's narrow second differs between ICU builds,
  // so pinning it here passed locally and failed in CI on the same Bun version.
  test('localizes the decimal separator but not the unit', () => {
    expect(getFormatters('de').duration(1500)).toBe('1,5s')
    expect(getFormatters('ja').duration(1500)).toBe('1.5s')
    expect(getFormatters('de').duration(800)).toBe('800ms')
  })
})

describe('dates', () => {
  test('renders a date-only string on the day it names', () => {
    expect(getFormatters('en').weekday('2026-08-26')).toBe('Wed')
    expect(getFormatters('en').weekdayDate('2026-08-26')).toBe('Wednesday, Aug 26')
    expect(getFormatters('en').monthYear('2026-08-26')).toBe('August 2026')
  })

  test('orders date parts per locale', () => {
    expect(getFormatters('en').date('2026-08-26')).toBe('Aug 26, 2026')
    expect(getFormatters('de').date('2026-08-26')).toBe('26.08.2026')
    expect(getFormatters('ja').date('2026-08-26')).toBe('2026/08/26')
  })
})

describe('monthDay', () => {
  test('prints the month and the day only', () => {
    const label = getFormatters('en').monthDay('2026-08-26')
    expect(label).toContain('Aug')
    expect(label).toContain('26')
    expect(label).not.toContain('2026')
    expect(label).not.toContain('Wed')
  })
})

describe('dateRange', () => {
  const formatters = getFormatters('en')
  const count = (text: string, needle: string) => text.split(needle).length - 1

  test('prints the year once when both dates share it', () => {
    const range = formatters.dateRange('2026-11-17', '2026-12-16')
    expect(count(range, '2026')).toBe(1)
    for (const part of ['Nov', '17', 'Dec', '16']) {
      expect(range).toContain(part)
    }
  })

  test('keeps both years when the range crosses a year boundary', () => {
    const range = formatters.dateRange('2025-12-17', '2026-12-16')
    expect(range).toContain('2025')
    expect(range).toContain('2026')
  })

  test('reads a one-day range as that day', () => {
    expect(formatters.dateRange('2026-08-26', '2026-08-26')).toBe(formatters.date('2026-08-26'))
  })
})

describe('time', () => {
  // Built from local parts, and formatted without a `timeZone`, so the
  // rendered clock matches the constructor arguments in any zone.
  const halfPastOne = new Date(2000, 0, 1, 13, 30)

  test('honors the requested hour cycle over the locale convention', () => {
    expect(getFormatters('en').time(halfPastOne, { hour12: true })).toBe('1:30 PM')
    expect(getFormatters('en').time(halfPastOne, { hour12: false })).toBe('13:30')
    // German defaults to 24-hour; the setting still wins.
    expect(getFormatters('de').time(halfPastOne, { hour12: true })).toBe('1:30 PM')
    expect(getFormatters('de').time(halfPastOne, { hour12: false })).toBe('13:30')
  })

  test('localizes the day period', () => {
    expect(getFormatters('ja').time(halfPastOne, { hour12: true })).toBe('午後1:30')
  })

  test('renders midnight and noon unambiguously', () => {
    const midnight = new Date(2000, 0, 1, 0, 5)
    const noon = new Date(2000, 0, 1, 12, 5)
    expect(getFormatters('en').time(midnight, { hour12: true })).toBe('12:05 AM')
    expect(getFormatters('en').time(midnight, { hour12: false })).toBe('00:05')
    expect(getFormatters('en').time(noon, { hour12: true })).toBe('12:05 PM')
    expect(getFormatters('en').time(noon, { hour12: false })).toBe('12:05')
  })
})

describe('getFormatters', () => {
  test('returns a stable object per locale so it is safe as a React dependency', () => {
    expect(getFormatters('fr')).toBe(getFormatters('fr'))
    expect(getFormatters('fr')).not.toBe(getFormatters('es'))
  })
})

describe('fileSize', () => {
  const unitOf = (bytes: number) => fileSizeIn(bytes).unit

  test('picks the largest power-of-1000 unit that keeps the size at least 1', () => {
    expect(unitOf(0)).toBe('byte')
    expect(unitOf(999)).toBe('byte')
    expect(unitOf(1000)).toBe('kilobyte')
    expect(unitOf(1_500_000)).toBe('megabyte')
    expect(unitOf(3_000_000_000_000)).toBe('gigabyte')
  })

  test('moves up a unit when the size rounds to 1000 of the smaller one', () => {
    expect(unitOf(999_949)).toBe('kilobyte')
    expect(unitOf(999_950)).toBe('megabyte')
    expect(getFormatters('en').fileSize(999_950)).toBe(getFormatters('en').fileSize(1_000_000))
    expect(unitOf(999_950_000)).toBe('gigabyte')
  })

  test('formats as Intl does for that unit, with at most one fraction digit', () => {
    const expected = new Intl.NumberFormat('en', {
      style: 'unit',
      unit: 'megabyte',
      unitDisplay: 'short',
      maximumFractionDigits: 1,
    }).format(1.5)
    expect(getFormatters('en').fileSize(1_540_000)).toBe(expected)
    expect(fileSizeIn(1_540_000).value).toBeCloseTo(1.54)
  })
})

describe('list', () => {
  test('joins items as Intl.ListFormat does for the locale', () => {
    const items = ['https://a.example', 'https://b.example', 'https://c.example']
    expect(getFormatters('de').list(items)).toBe(new Intl.ListFormat('de', { type: 'conjunction' }).format(items))
  })
})
