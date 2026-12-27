/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { defaultModelOpus55 } from '@shared/defaults/models'
import { pickModelsDefaults } from './pick-defaults'

const serverPayload = (version: number) => ({
  version,
  data: [{ ...defaultModelOpus55, name: `Server v${version}` }],
})

describe('pickModelsDefaults', () => {
  test('is null when there is no payload (Local mode, offline first launch)', () => {
    expect(pickModelsDefaults(undefined)).toBeNull()
  })

  test('adopts the payload as shipped', () => {
    const server = serverPayload(3)
    const picked = pickModelsDefaults(server)
    expect(picked?.version).toBe(3)
    expect(picked?.data).toBe(server.data)
  })

  test('takes image support from the payload', () => {
    const imageSupport = { [defaultModelOpus55.id]: 'unsupported' } as const
    expect(pickModelsDefaults({ ...serverPayload(2), imageSupport })?.imageSupport).toBe(imageSupport)
  })

  test('leaves a payload without image support to detection', () => {
    expect(pickModelsDefaults(serverPayload(2))?.imageSupport).toEqual({})
  })

  test('is null for a payload that is not a real version or a list', () => {
    for (const version of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(pickModelsDefaults(serverPayload(version))).toBeNull()
    }
    expect(pickModelsDefaults({ version: 2, data: null as unknown as [] })).toBeNull()
  })

  test('adopts a payload that shares no id with the seed lineup (an admin-only lineup)', () => {
    const adminOnly = { version: 2, data: [{ ...defaultModelOpus55, id: 'admin-row', name: 'Admin' }] }
    expect(pickModelsDefaults(adminOnly)?.data).toBe(adminOnly.data)
  })
})
