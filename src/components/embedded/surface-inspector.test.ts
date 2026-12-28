/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'

import { createSurfaceConnection } from './surface-connection'
import { inspectEspTraffic, inspectorBufferKey, inspectorStringLimit, type EspTrafficRecord } from './surface-inspector'

/** Reads the page's traffic buffer the way the panel does, and returns what was added after this call. */
const watch = () => {
  const buffer = () => ((window as unknown as Record<string, EspTrafficRecord[]>)[inspectorBufferKey] ??= [])
  const start = buffer().length
  return () => buffer().slice(start)
}

describe('surface inspector', () => {
  // The tap is dev-only and bun test runs against the production contract, so switch it on for these tests.
  const originalDev = import.meta.env.DEV
  beforeAll(() => {
    import.meta.env.DEV = true
  })
  afterAll(() => {
    import.meta.env.DEV = originalDev
  })

  it('keeps a numbered record per message, tagged with the load of the app', () => {
    const published = watch()
    inspectEspTraffic({ direction: 'host→guest', sessionId: 's', surface: null, at: 1, message: { id: 1 } })
    inspectEspTraffic({ direction: 'guest→host', sessionId: 's', surface: null, at: 2, message: { id: 1 } })
    const [first, second] = published()
    expect(first.message).toEqual({ id: 1 })
    expect(second.seq).toBe(first.seq + 1)
    expect(second.pageLoad).toBe(first.pageLoad)
  })

  it('cuts long strings and survives a cyclic payload', () => {
    const published = watch()
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    inspectEspTraffic({
      direction: 'guest→host',
      sessionId: 's',
      surface: 'artifact',
      at: 1,
      message: { data: 'x'.repeat(inspectorStringLimit + 50) },
    })
    inspectEspTraffic({ direction: 'guest→host', sessionId: 's', surface: 'artifact', at: 2, message: cycle })
    const [long, cyclic] = published()
    expect((long.message as { data: string }).data).toContain('[+50 chars]')
    expect(cyclic.message).toBeNull()
  })

  it("records a connection's traffic in both directions, and only for its own session", async () => {
    const published = watch()
    const sent: unknown[] = []
    let deliver: (data: unknown) => void = () => {}
    const connection = createSurfaceConnection({
      transport: {
        send: (message) => sent.push(message),
        subscribe: (listener) => {
          deliver = listener.onMessage
          return () => {}
        },
      },
      sessionId: 'mine',
      host: { name: 'Thunderbolt', capabilities: {}, context: { theme: 'light', locale: 'en', platform: 'web' } },
    })
    const envelope = { jsonrpc: '2.0', protocol: 'thunderbolt-embedded-surface' }
    deliver({ ...envelope, sessionId: 'other', id: 1, method: 'ui/initialize', params: {} })
    deliver({
      ...envelope,
      sessionId: 'mine',
      id: 1,
      method: 'ui/initialize',
      params: { protocolVersion: 1, surface: 'browser', name: 'Page', capabilities: {} },
    })
    await connection.ready
    connection.close()
    const records = published()
    expect(records.map((record) => record.direction)).toEqual(['guest→host', 'host→guest'])
    expect(records.every((record) => record.sessionId === 'mine')).toBe(true)
    expect(sent).toHaveLength(1)
  })
})
