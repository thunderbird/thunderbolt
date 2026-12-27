/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { loggableError } from './loggable-error'

describe('loggableError', () => {
  it('drops the bound parameters of a query error', () => {
    const cause = new Error('NOT NULL constraint failed: models_secrets.binding')
    const logged = loggableError(new DrizzleQueryError('insert into "models_secrets" ...', ['sk-secret'], cause))
    expect(JSON.stringify(logged)).not.toContain('sk-secret')
    expect(logged).toEqual({ name: 'DrizzleQueryError', query: 'insert into "models_secrets" ...', cause })
  })

  it('leaves any other error as it is', () => {
    const error = new Error('plain')
    expect(loggableError(error)).toBe(error)
  })
})
