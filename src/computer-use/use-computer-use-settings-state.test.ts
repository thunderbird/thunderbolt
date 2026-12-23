/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { computerConnectionErrorMessage } from './use-computer-use-settings-state'

describe('NOCA connection error copy', () => {
  it('preserves useful readiness and HTTP status details', () => {
    expect(
      computerConnectionErrorMessage(
        'NOCA returned HTTP 503. Check controller readiness or refresh the observation before retrying.',
      ),
    ).toContain('HTTP 503')
    expect(
      computerConnectionErrorMessage(new Error('NOCA is not ready. Check desktop permissions and controller health.')),
    ).toContain('desktop permissions')
  })
  it('does not display unknown native or transport text', () => {
    expect(computerConnectionErrorMessage('sensitive transport detail')).not.toContain('sensitive transport detail')
  })
})
