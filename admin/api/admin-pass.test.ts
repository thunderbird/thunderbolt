/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { createClient, HttpError, type HttpClient } from '@/lib/http'
import { describe, expect, it } from 'bun:test'
import { adminPassRenewBeforeMs, createAdminPassSource, getAdminPassSource } from './admin-pass'

const ttlMs = 5 * 60_000

/**
 * The public server's mint, answering pass-1, pass-2, … each valid for five minutes. Its clock is
 * `clockSkewMs` ahead of this device's.
 */
const setup = (status = 200, clockSkewMs = 0) => {
  const clock = { now: 1_000_000 }
  const mints: Request[] = []
  const http = createClient({
    prefixUrl: 'http://app.test/v1',
    fetch: async (input) => {
      mints.push(input as Request)
      if (status !== 200) {
        return Response.json({ code: 'ADMIN_REQUIRED' }, { status })
      }
      return Response.json({
        pass: `pass-${mints.length}`,
        expiresAt: new Date(clock.now + clockSkewMs + ttlMs).toISOString(),
        expiresIn: ttlMs / 1000,
      })
    },
  })
  return { http, mints, clock, source: createAdminPassSource(http, () => clock.now) }
}

describe('createAdminPassSource', () => {
  it('mints on the public server with a POST to admin-pass', async () => {
    const { source, mints } = setup()

    expect(await source.get()).toBe('pass-1')
    expect(mints.map((request) => `${request.method} ${request.url}`)).toEqual(['POST http://app.test/v1/admin-pass'])
  })

  it('reuses a live pass, and shares one mint among the requests made while it runs', async () => {
    const { source, mints } = setup()

    expect(await Promise.all([source.get(), source.get(), source.get()])).toEqual(['pass-1', 'pass-1', 'pass-1'])
    expect(await source.get()).toBe('pass-1')
    expect(mints).toHaveLength(1)
  })

  it('mints anew once the pass is within 30 s of expiring', async () => {
    const { source, clock } = setup()
    await source.get()

    clock.now += ttlMs - adminPassRenewBeforeMs - 1
    expect(await source.get()).toBe('pass-1')
    clock.now += 1
    expect(await source.get()).toBe('pass-2')
  })

  it('reckons the expiry on this device, so a clock far off the server does not mint per request', async () => {
    for (const skew of [-10 * 60_000, 10 * 60_000]) {
      const { source, mints } = setup(200, skew)
      await source.get()
      await source.get()
      expect(mints).toHaveLength(1)
    }
  })

  it('replaces the refused pass on renew, whatever it has left', async () => {
    const { source } = setup()
    await source.get()

    expect(await source.renew('pass-1')).toBe('pass-2')
    expect(await source.get()).toBe('pass-2')
  })

  it("doesn't mint again for a pass another request already replaced", async () => {
    const { source, mints } = setup()
    await source.get()
    await source.renew('pass-1')

    expect(await source.renew('pass-1')).toBe('pass-2')
    expect(mints).toHaveLength(2)
  })

  it("gives every request waiting on a refused mint the refusal's body", async () => {
    const { source, mints } = setup(403)

    const failures = await Promise.all(
      [source.get(), source.get()].map((waiting) => waiting.catch((error: unknown) => error)),
    )

    expect(mints).toHaveLength(1)
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(HttpError)
      expect((failure as HttpError).response.status).toBe(403)
      expect(await (failure as HttpError).response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
    }
  })

  it('keeps nothing from a mint that throws before it sends, so the next request asks again', async () => {
    const calls = { count: 0 }
    const http = {
      post: () => {
        calls.count += 1
        throw new TypeError('Invalid URL')
      },
    } as unknown as HttpClient
    const source = createAdminPassSource(http)

    await expect(source.get()).rejects.toThrow('Invalid URL')
    await expect(source.get()).rejects.toThrow('Invalid URL')
    expect(calls.count).toBe(2)
  })

  it('keeps nothing from a refused mint, so the next request asks again', async () => {
    const { source, mints } = setup(403)

    await expect(source.get()).rejects.toThrow()
    await expect(source.get()).rejects.toThrow()
    expect(mints).toHaveLength(2)
  })
})

describe('getAdminPassSource', () => {
  it('shares one source per app session, and starts a new one when the session changes', () => {
    const { http } = setup()
    const first = getAdminPassSource(http, 'user-1:session-1')

    expect(getAdminPassSource(http, 'user-1:session-1')).toBe(first)
    expect(getAdminPassSource(http, 'user-2:session-2')).not.toBe(first)
  })
})
