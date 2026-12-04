/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { overallVerdict } from './report'

test('overall verdict prioritizes regressions, then improvements and measured rows', () => {
  expect(overallVerdict(['improved', 'regressed', 'unchanged'])).toBe('regressed')
  expect(overallVerdict(['not_measured', 'unchanged', 'improved'])).toBe('improved')
  expect(overallVerdict(['not_measured', 'unchanged'])).toBe('unchanged')
  expect(overallVerdict(['not_measured'])).toBe('not_measured')
})
