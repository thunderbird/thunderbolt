/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { describeCallShape } from './call-shape.ts'

describe('describeCallShape', () => {
  it('shows required arguments as an example and names the optional ones', () => {
    const schema = {
      type: 'object',
      properties: { command: { type: 'string' }, timeout: { type: 'number' } },
      required: ['command'],
    }
    expect(describeCallShape('bash', schema)).toBe('bash {"command":"…"} (optional: timeout)')
  })

  it('uses a placeholder of each argument’s kind, looking through nullable unions', () => {
    const schema = {
      type: 'object',
      properties: {
        count: { type: 'integer' },
        inputs: { anyOf: [{ type: 'null' }, { type: 'array' }] },
        flag: { type: ['null', 'boolean'] },
        edit: { type: 'object' },
      },
      required: ['count', 'inputs', 'flag', 'edit'],
    }
    expect(describeCallShape('t', schema)).toBe('t {"count":0,"inputs":[],"flag":false,"edit":{}}')
  })

  it('shows an empty object for a tool without parameters', () => {
    expect(describeCallShape('get_app_context', undefined)).toBe('get_app_context {}')
  })
})
