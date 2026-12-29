/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createTurnTelemetry } from './turn-telemetry'
import { withProviderResponseTiming } from './provider-response-timing'

describe('provider response timing', () => {
  it('separates setup, first response-body byte, and first visible token without changing bytes', async () => {
    let now = 0
    const telemetry = createTurnTelemetry({ now: () => now })
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const upstream = new Response(
      new ReadableStream<Uint8Array>({
        start(value) {
          controller = value
        },
      }),
      {
        status: 200,
        headers: { 'X-Provider': 'local' },
      },
    )
    const fetch = withProviderResponseTiming(
      async (_input: RequestInfo | URL) => upstream,
      () => telemetry,
    )
    now = 200
    const response = await fetch('http://localhost:11434/v1/chat/completions')
    expect(telemetry.getStartupTiming()).toEqual({})
    expect(response.headers.get('X-Provider')).toBe('local')
    const reader = response.body!.getReader()
    now = 300
    controller.enqueue(new Uint8Array())
    await reader.read()
    expect(telemetry.getStartupTiming()).toEqual({})
    now = 1500
    controller.enqueue(new Uint8Array([1, 2, 3]))
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 2, 3]))
    expect(telemetry.getStartupTiming()).toEqual({ requestStartMs: 200, firstByteMs: 1300 })
    now = 2200
    telemetry.markFirstToken()
    controller.close()
    await reader.read()
    expect(telemetry.getStartupTiming()).toEqual({ requestStartMs: 200, firstByteMs: 1300, firstTokenMs: 2200 })
    expect(telemetry.buildPayload('success')).not.toHaveProperty('firstByteMs')
  })

  it('captures the recorder at dispatch rather than attributing a late response to a later turn', async () => {
    let now = 0
    const first = createTurnTelemetry({ now: () => now })
    let current = first
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const fetch = withProviderResponseTiming(
      async (_input: RequestInfo | URL) =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(value) {
              controller = value
            },
          }),
        ),
      () => current,
    )
    now = 10
    const response = await fetch('http://localhost:11434')
    const second = createTurnTelemetry({ now: () => now })
    current = second
    now = 100
    const reader = response.body!.getReader()
    controller.enqueue(new Uint8Array([1]))
    controller.close()
    await reader.read()
    expect(first.getStartupTiming()).toEqual({ requestStartMs: 10, firstByteMs: 90 })
    expect(second.getStartupTiming()).toEqual({})
  })

  it('does not count an unsuccessful HTTP response or an empty stream as a first byte', async () => {
    const telemetry = createTurnTelemetry()
    const fail = withProviderResponseTiming(
      async (_input: RequestInfo | URL) => new Response('error', { status: 503 }),
      () => telemetry,
    )
    expect(await (await fail('http://localhost:11434')).text()).toBe('error')
    const empty = withProviderResponseTiming(
      async (_input: RequestInfo | URL) => new Response(null, { status: 204 }),
      () => telemetry,
    )
    expect((await empty('http://localhost:11434')).status).toBe(204)
    expect(telemetry.getStartupTiming()).toEqual({})
  })
})
