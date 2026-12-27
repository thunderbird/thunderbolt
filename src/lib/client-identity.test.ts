/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { getClientInfo } from './client-identity'

const env = import.meta.env as Record<string, unknown>

describe('getClientInfo', () => {
  let saved: unknown

  beforeEach(() => {
    saved = env.VITE_APP_VERSION
  })

  afterEach(() => {
    // Assigning undefined to a Bun-backed env key would stringify it, so delete instead.
    if (saved === undefined) {
      delete env.VITE_APP_VERSION
      return
    }
    env.VITE_APP_VERSION = saved
  })

  it('identifies as thunderbolt with the build version', () => {
    env.VITE_APP_VERSION = '1.2.3'
    expect(getClientInfo()).toEqual({ name: 'thunderbolt', version: '1.2.3' })
  })

  it('falls back to a dev version when the build has none', () => {
    delete env.VITE_APP_VERSION
    expect(getClientInfo()).toEqual({ name: 'thunderbolt', version: '0.0.0-dev' })
  })

  it('treats a stringified undefined as no version', () => {
    env.VITE_APP_VERSION = 'undefined'
    expect(getClientInfo().version).toBe('0.0.0-dev')
  })
})
