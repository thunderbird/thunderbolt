/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'

import { createSurfaceConnection } from './surface-connection'
import {
  espInspectorEvent,
  inspectEspTraffic,
  inspectorBufferKey,
  inspectorStringLimit,
  type EspTrafficRecord,
} from './surface-inspector'

const collect = () => {
  const records: EspTrafficRecord[] = []
  const listener = (event: Event) => records.push(JSON.parse((event as CustomEvent<string>).detail))
  window.addEventListener(espInspectorEvent, listener)
  return { records, stop: () => window.removeEventListener(espInspectorEvent, listener) }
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

  it('publishes a numbered JSON copy and keeps it in the replay buffer', () => {
    const { records, stop } = collect()
    inspectEspTraffic({ direction: 'host→guest', sessionId: 's', surface: null, at: 1, message: { id: 1 } })
    stop()
    expect(records).toHaveLength(1)
    expect(records[0].message).toEqual({ id: 1 })
    const buffer = (window as unknown as Record<string, EspTrafficRecord[]>)[inspectorBufferKey]
    expect(buffer.at(-1)?.seq).toBe(records[0].seq)
  })

  it('cuts long strings and survives a cyclic payload', () => {
    const { records, stop } = collect()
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
    stop()
    expect((records[0].message as { data: string }).data).toContain('[+50 chars]')
    expect(records[1].message).toBeNull()
  })

  it("reports a connection's traffic in both directions, and only for its own session", async () => {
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
    const { records, stop } = collect()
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
    stop()
    connection.close()
    expect(records.map((record) => record.direction)).toEqual(['guest→host', 'host→guest'])
    expect(records.every((record) => record.sessionId === 'mine')).toBe(true)
    expect(sent).toHaveLength(1)
  })
})
