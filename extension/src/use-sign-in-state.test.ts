/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { signInReducer } from './use-sign-in-state'

const initial = {
  step: 'email' as const,
  email: 'a@b.co',
  code: '',
  challengeToken: null,
  isPending: false,
  error: null,
}

describe('signInReducer', () => {
  it('keeps only the first eight digits of a pasted code', () => {
    expect(signInReducer(initial, { type: 'setCode', code: '1234 5678 9' }).code).toBe('12345678')
  })

  it('moves to the code step with the challenge token', () => {
    const state = signInReducer({ ...initial, isPending: true }, { type: 'codeSent', challengeToken: 'ct' })
    expect(state).toMatchObject({ step: 'code', challengeToken: 'ct', isPending: false })
  })

  it('restarts but keeps the email', () => {
    const state = signInReducer({ ...initial, step: 'code', challengeToken: 'ct', code: '1' }, { type: 'restart' })
    expect(state).toMatchObject({ step: 'email', email: 'a@b.co', code: '', challengeToken: null })
  })
})
