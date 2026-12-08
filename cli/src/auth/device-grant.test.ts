/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * State-machine coverage for the RFC 8628 poll loop. Time and the network are
 * injected (DI over mocking): a controllable fake clock records sleeps and
 * advances a virtual now on each sleep, and a scripted transport returns a queued
 * sequence of poll results. No real timers or sockets are touched.
 */

import { describe, expect, it } from 'bun:test'
import {
  DeviceGrantError,
  pollForToken,
  systemClock,
  type DeviceCodeResponse,
  type TokenPollResult,
} from './device-grant.ts'
import { createHttpTransport, type FetchFn } from './http-transport.ts'

const code: DeviceCodeResponse = {
  deviceCode: 'dev-code',
  userCode: 'WDJB-MJHT',
  verificationUri: 'https://app.test/device',
  verificationUriComplete: 'https://app.test/device?user_code=WDJB-MJHT',
  intervalSeconds: 5,
  expiresInSeconds: 300,
}

/** Fake clock: `sleep` advances a virtual now and logs the requested delay. */
const fakeClock = (start = 0) => {
  const sleeps: number[] = []
  const state = { now: start }
  return {
    sleeps,
    clock: {
      now: () => state.now,
      sleep: async (ms: number) => {
        sleeps.push(ms)
        state.now += ms
      },
    },
  }
}

/** Transport that dispenses a scripted sequence of `pollToken` results. */
const scriptedTransport = (results: TokenPollResult[]) => {
  const calls = { count: 0 }
  return {
    calls,
    transport: {
      requestCode: async () => code,
      pollToken: async () => {
        const next = results[calls.count]
        calls.count += 1
        if (!next) throw new Error('transport exhausted: pollToken called more times than scripted')
        return next
      },
    },
  }
}

describe('pollForToken', () => {
  it('rejects an already-cancelled grant before polling', async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const { transport, calls } = scriptedTransport([{ kind: 'approved', token: 'late' }])
    await expect(pollForToken(code, transport, fakeClock().clock, controller.signal)).rejects.toThrow('cancelled')
    expect(calls.count).toBe(0)
  })

  it('does not accept approval delivered by a transport after cancellation', async () => {
    const controller = new AbortController()
    const response = Promise.withResolvers<TokenPollResult>()
    const transport = { requestCode: async () => code, pollToken: () => response.promise }
    const pending = pollForToken(code, transport, fakeClock().clock, controller.signal)
    controller.abort(new Error('cancelled'))
    response.resolve({ kind: 'approved', token: 'late' })
    await expect(pending).rejects.toThrow('cancelled')
  })

  it('polls immediately, then sleeps the interval between attempts, until approved', async () => {
    const { clock, sleeps } = fakeClock()
    const { transport, calls } = scriptedTransport([
      { kind: 'pending' },
      { kind: 'pending' },
      { kind: 'approved', token: 'signed.jwt' },
    ])

    expect(await pollForToken(code, transport, clock)).toBe('signed.jwt')
    expect(calls.count).toBe(3)
    // Poll-first: three polls, an interval sleep only *between* them (no lead wait).
    expect(sleeps).toEqual([5000, 5000])
  })

  it('widens the interval by 5s after slow_down (RFC 8628 §3.5)', async () => {
    const { clock, sleeps } = fakeClock()
    const { transport } = scriptedTransport([
      { kind: 'pending' },
      { kind: 'slow_down' },
      { kind: 'approved', token: 'tok' },
    ])

    await pollForToken(code, transport, clock)
    expect(sleeps).toEqual([5000, 10000])
  })

  it('keeps polling through a 429 from the token endpoint, widening the interval, until approved', async () => {
    const { clock, sleeps } = fakeClock()
    const responses = [
      Response.json({ error: 'authorization_pending' }, { status: 400 }),
      Response.json({ message: 'Too many requests. Please try again later.' }, { status: 429 }),
      Response.json({ error: 'authorization_pending' }, { status: 400 }),
      Response.json({ token_type: 'Bearer' }, { headers: { 'set-auth-token': 'signed.jwt' } }),
    ]
    const fetchFn: FetchFn = async () => {
      const next = responses.shift()
      if (!next) throw new Error('fetch exhausted: polled more times than scripted')
      return next
    }

    expect(await pollForToken(code, createHttpTransport('https://api.test/v1/api/auth', fetchFn), clock)).toBe(
      'signed.jwt',
    )
    expect(sleeps).toEqual([5000, 10000, 10000])
  })

  it('keeps polling at the same interval through a 503 from the token endpoint, until approved', async () => {
    const { clock, sleeps } = fakeClock()
    const responses = [
      new Response('<html>Service Unavailable</html>', { status: 503 }),
      Response.json({ token_type: 'Bearer' }, { headers: { 'set-auth-token': 'signed.jwt' } }),
    ]
    const fetchFn: FetchFn = async () => {
      const next = responses.shift()
      if (!next) throw new Error('fetch exhausted: polled more times than scripted')
      return next
    }

    expect(await pollForToken(code, createHttpTransport('https://api.test/v1/api/auth', fetchFn), clock)).toBe(
      'signed.jwt',
    )
    expect(sleeps).toEqual([5000])
  })

  it('stops at the code expiry when every poll answers 5xx', async () => {
    const { clock } = fakeClock()
    let polls = 0
    const fetchFn: FetchFn = async () => {
      polls += 1
      return Response.json({ error: 'service_unavailable' }, { status: 503 })
    }

    await expect(
      pollForToken(code, createHttpTransport('https://api.test/v1/api/auth', fetchFn), clock),
    ).rejects.toMatchObject({ name: 'DeviceGrantError', reason: 'expired_token' })
    // 300s code, 5s interval: polls at 0, 5, …, 295s.
    expect(polls).toBe(60)
  })

  it('throws access_denied when the user denies (on the very first poll)', async () => {
    const { clock, sleeps } = fakeClock()
    const { transport, calls } = scriptedTransport([{ kind: 'denied' }])

    const err = await pollForToken(code, transport, clock).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DeviceGrantError)
    expect((err as DeviceGrantError).reason).toBe('access_denied')
    expect(calls.count).toBe(1)
    expect(sleeps).toEqual([])
  })

  it('throws expired_token when the server reports expiry', async () => {
    const { clock } = fakeClock()
    const { transport } = scriptedTransport([{ kind: 'pending' }, { kind: 'expired' }])

    const err = await pollForToken(code, transport, clock).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DeviceGrantError)
    expect((err as DeviceGrantError).reason).toBe('expired_token')
  })

  it('enforces the client-side deadline as a backstop once elapsed', async () => {
    const { clock } = fakeClock()
    // Deadline 6s out with a 5s interval: poll, sleep 5s, poll, sleep 5s → now 10s > 6s.
    const shortCode = { ...code, expiresInSeconds: 6 }
    const { transport, calls } = scriptedTransport([{ kind: 'pending' }, { kind: 'pending' }])

    const err = await pollForToken(shortCode, transport, clock).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DeviceGrantError)
    expect((err as DeviceGrantError).reason).toBe('expired_token')
    expect(calls.count).toBe(2)
  })

  it('aborts a pending poll sleep without polling or retaining an abort listener', async () => {
    let releaseSleep: (() => void) | undefined
    const controller = new AbortController()
    const transport = scriptedTransport([{ kind: 'pending' }])
    const clock = {
      now: () => 0,
      sleep: (_ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          releaseSleep = resolve
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    }

    const pending = pollForToken(code, transport.transport, clock, controller.signal)
    await Promise.resolve()
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(transport.calls.count).toBe(1)
    releaseSleep?.()
  })

  it('clears the real system timer when cancellation interrupts a long poll interval', async () => {
    const controller = new AbortController()
    const cancellableSleep: (ms: number, signal: AbortSignal) => Promise<void> = systemClock.sleep
    const pending = cancellableSleep(5_000, controller.signal)
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
