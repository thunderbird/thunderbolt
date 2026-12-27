/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { timeline } from './timeline'

test('timeline uses chronological quarters, with undated features at the end', () => {
  expect(timeline.length).toBeGreaterThan(0)
  const periods = timeline.map(({ label }) => {
    if (label === 'Unscheduled') return Infinity
    expect(label).toMatch(/^Q[1-4] \d{4}$/)
    const [quarter, year] = label.split(' ')
    return Number(year) * 4 + Number(quarter.slice(1))
  })
  expect(periods).toEqual([...new Set(periods)].sort((a, b) => a - b))
})

test('each feature has a stable anchor and public copy', () => {
  const ids = new Set<string>()
  for (const period of timeline) {
    expect(period.features.length).toBeGreaterThan(0)
    for (const { id } of [period, ...period.features]) {
      expect(id).toMatch(/^[a-z][a-z0-9-]*$/)
      expect(ids.has(id)).toBe(false)
      ids.add(id)
    }
    for (const { title, description } of period.features) {
      expect(title.trim()).not.toBe('')
      expect(description.trim()).not.toBe('')
      expect(`${title} ${description}`).not.toMatch(/linear\.app|THU-\d+|\d{4}-\d\d-\d\d/i)
    }
  }
})
