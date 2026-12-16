/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { parseOptions } from './run'

test('options select deduplicated groups in report order and preserve input paths', () => {
  expect(parseOptions(['--only', 'licenses,lines,licenses', '--lcov', 'my coverage.info', '--json'])).toMatchObject({
    groups: ['lines', 'licenses'],
    lcov: 'my coverage.info',
    json: true,
  })
})

test('unknown options and groups are usage errors', () => {
  expect(() => parseOptions(['--unknown'])).toThrow()
  expect(() => parseOptions(['--only', 'lines,typo'])).toThrow('typo')
  expect(() => parseOptions(['--base'])).toThrow()
})
