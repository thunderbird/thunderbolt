/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { createBackendFetch, type FetchFn, requestSignInCode, UnauthorizedError, verifySignInCode } from './api'

type Call = { input: RequestInfo | URL; init?: RequestInit }

const mockFetch = (response: Response) => {
  const calls: Call[] = []
  const fetchFn: FetchFn = async (input, init) => {
    calls.push({ input, init })
    return response
  }
  return { fetchFn, calls }
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { ...init, headers: { 'Content-Type': 'application/json', ...init.headers } })

describe('requestSignInCode', () => {
  it('returns the challenge token for an approved address', async () => {
    const { fetchFn, calls } = mockFetch(json({ success: true, challengeToken: 'ct' }))
    expect(await requestSignInCode('a@b.co', fetchFn)).toEqual({ status: 'sent', challengeToken: 'ct' })
    expect(String(calls[0].input)).toEndWith('/waitlist/join')
    expect(new Headers(calls[0].init?.headers).get('X-App-Version')).toBeTruthy()
  })

  it('reports a waitlisted address when no token comes back', async () => {
    const { fetchFn } = mockFetch(json({ success: true }))
    expect(await requestSignInCode('a@b.co', fetchFn)).toEqual({ status: 'waitlisted' })
  })

  it('surfaces the server message on failure', async () => {
    const { fetchFn } = mockFetch(json({ error: 'code_already_sent', message: 'Wait a moment' }, { status: 429 }))
    expect(requestSignInCode('a@b.co', fetchFn)).rejects.toThrow('Wait a moment')
  })
})

describe('verifySignInCode', () => {
  it('sends the challenge token and returns the bearer token', async () => {
    const { fetchFn, calls } = mockFetch(json({}, { headers: { 'set-auth-token': 'bearer-123' } }))
    expect(await verifySignInCode('a@b.co', '12345678', 'ct', fetchFn)).toBe('bearer-123')
    expect(new Headers(calls[0].init?.headers).get('x-challenge-token')).toBe('ct')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ email: 'a@b.co', otp: '12345678' })
  })

  it('fails when the server returns no token', async () => {
    const { fetchFn } = mockFetch(json({}))
    expect(verifySignInCode('a@b.co', '1', 'ct', fetchFn)).rejects.toThrow('no token')
  })

  it('falls back to the status code when the body has no message', async () => {
    const { fetchFn } = mockFetch(new Response('nope', { status: 400 }))
    expect(verifySignInCode('a@b.co', '1', 'ct', fetchFn)).rejects.toThrow('Request failed (400)')
  })
})

describe('createBackendFetch', () => {
  it('adds the version header and keeps existing headers', async () => {
    const { fetchFn, calls } = mockFetch(new Response('ok'))
    await createBackendFetch(fetchFn)('http://x', { headers: { Authorization: 'Bearer t' } })
    const headers = new Headers(calls[0].init?.headers)
    expect(headers.get('Authorization')).toBe('Bearer t')
    expect(headers.get('X-App-Version')).toBeTruthy()
  })

  it('throws UnauthorizedError on 401', async () => {
    const { fetchFn } = mockFetch(new Response('', { status: 401 }))
    expect(createBackendFetch(fetchFn)('http://x')).rejects.toBeInstanceOf(UnauthorizedError)
  })
})
