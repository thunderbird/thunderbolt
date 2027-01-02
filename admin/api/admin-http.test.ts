/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { appVersionUnsupported } from '@/lib/app-version-unsupported'
import { createAuthenticatedClient, HttpError } from '@/lib/http'
import { QueryClient } from '@tanstack/react-query'
import { getClock } from '@/testing-library'
import { afterEach, describe, expect, it, jest } from 'bun:test'
import {
  adminReadTimeoutMs,
  AdminServerUnavailableError,
  createAdminHttpClient,
  isLocalNetworkAccessDenied,
  retryAdminQuery,
  setAdminQueryDefaults,
} from './admin-http'
import type { AdminPassSource } from './admin-pass'
import { AdminApiError } from './client'

const adminApiUrl = 'http://admin.test/v1'

/** A pass source handing out pass-1, pass-2, … one per mint. */
const createPasses = () => {
  const minted: string[] = []
  const mint = async () => {
    minted.push(`pass-${minted.length + 1}`)
    return minted.at(-1)!
  }
  const source: AdminPassSource = { get: async () => minted.at(-1) ?? mint(), renew: mint }
  return { source, minted }
}

/** A fake network whose replies `respond` decides; `null` fails like a dropped connection. */
const setup = (respond: (request: Request) => Response | null = () => Response.json({ ok: true })) => {
  const requests: Request[] = []
  const fetch = async (input: RequestInfo | URL) => {
    const request = input as Request
    requests.push(request)
    const response = respond(request)
    if (!response) {
      throw new TypeError('Failed to fetch')
    }
    return response
  }
  return { fetch, requests }
}

/** Collect the window events named `type` while `run` runs. */
const collectEvents = async (type: string, run: () => Promise<unknown>) => {
  const events: Event[] = []
  const listener = (event: Event) => events.push(event)
  window.addEventListener(type, listener)
  try {
    await run()
  } finally {
    window.removeEventListener(type, listener)
  }
  return events
}

describe('createAdminHttpClient', () => {
  it('sends the pass and the app language, and no cookie or device headers', async () => {
    const { fetch, requests } = setup()
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    expect(await admin.get('admin/members', { searchParams: { q: 'ada' } }).json()).toEqual({ ok: true })

    const [request] = requests
    expect(request.url).toBe('http://admin.test/v1/admin/members?q=ada')
    expect(request.headers.get('authorization')).toBe('Bearer pass-1')
    expect(request.headers.get('x-app-language')).toBeTruthy()
    expect(request.headers.get('x-device-id')).toBeNull()
    expect(request.headers.get('x-device-name')).toBeNull()
    expect(request.credentials).toBe('omit')
  })

  it("stays apart from the app's client even when ADMIN_API_URL is the app backend's own URL", async () => {
    const cloudUrl = 'http://cloud.test/v1'
    const { fetch, requests } = setup(() => new Response(null, { status: 401 }))
    // The app client, as the app builds it: its hooks act on every request under `cloudUrl`.
    createAuthenticatedClient(cloudUrl, () => 'app-token', { fetch })
    const admin = createAdminHttpClient(cloudUrl, createPasses().source, { fetch })

    const signedOut = await collectEvents('powersync_credentials_invalid', () =>
      admin.get('admin/members').catch(() => {}),
    )

    expect(signedOut).toEqual([])
    expect(requests.map((request) => request.headers.get('authorization'))).toEqual(['Bearer pass-1', 'Bearer pass-2'])
    expect(requests.every((request) => request.credentials === 'omit')).toBe(true)
  })

  it('mints once more on a 401 and retries with the new pass, then lets a second 401 stand', async () => {
    const { fetch, requests } = setup(() => new Response(null, { status: 401 }))
    const { source, minted } = createPasses()
    const admin = createAdminHttpClient(adminApiUrl, source, { fetch })

    const error = await admin.post('admin/groups', { json: { name: 'Ops' } }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(HttpError)
    expect((error as HttpError).response.status).toBe(401)
    expect(minted).toEqual(['pass-1', 'pass-2'])
    expect(requests.map((request) => request.headers.get('authorization'))).toEqual(['Bearer pass-1', 'Bearer pass-2'])
    expect(await Promise.all(requests.map((request) => request.json()))).toEqual([{ name: 'Ops' }, { name: 'Ops' }])
  })

  it('recovers from one 401 with a fresh pass', async () => {
    const { fetch } = setup((request) =>
      request.headers.get('authorization') === 'Bearer pass-2'
        ? Response.json({ ok: true })
        : new Response(null, { status: 401 }),
    )
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    expect(await admin.get('admin/members').json()).toEqual({ ok: true })
  })

  it("hands a 426 to the app's upgrade screen, with the minimum version", async () => {
    const { fetch } = setup(() =>
      Response.json({ code: 'APP_VERSION_UNSUPPORTED', minAppVersion: '9.0.0' }, { status: 426 }),
    )
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    const blocked = await collectEvents(appVersionUnsupported, async () => {
      await expect(admin.get('admin/members')).rejects.toBeInstanceOf(HttpError)
    })

    expect(blocked.map((event) => (event as CustomEvent).detail)).toEqual([{ minAppVersion: '9.0.0' }])
  })

  it("doesn't retry other refusals", async () => {
    const { fetch, requests } = setup(() => Response.json({ code: 'ADMIN_REQUIRED' }, { status: 403 }))
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    await expect(admin.get('admin/members')).rejects.toBeInstanceOf(HttpError)
    expect(requests).toHaveLength(1)
  })

  it('sends nothing to the admin server when the mint is refused', async () => {
    const { fetch, requests } = setup()
    const refused = new HttpError(Response.json({ code: 'ADMIN_REQUIRED' }, { status: 403 }))
    const admin = createAdminHttpClient(
      adminApiUrl,
      { get: () => Promise.reject(refused), renew: () => Promise.reject(refused) },
      { fetch },
    )

    await expect(admin.get('admin/members')).rejects.toBe(refused)
    expect(requests).toEqual([])
  })

  it('says the admin server is not configured, and mints nothing, without an admin API URL', async () => {
    const { fetch, requests } = setup()
    const { source, minted } = createPasses()
    const admin = createAdminHttpClient(null, source, { fetch })

    const error = await admin.get('admin/members').catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AdminServerUnavailableError)
    expect((error as AdminServerUnavailableError).problem).toBe('not_configured')
    expect(minted).toEqual([])
    expect(requests).toEqual([])
  })

  it('says the admin server is unreachable on a network failure, and keeps the cause', async () => {
    const { fetch } = setup(() => null)
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, {
      fetch,
      localNetworkAccessDenied: async () => false,
    })

    const error = await admin.get('admin/members').catch((caught: unknown) => caught)
    expect((error as AdminServerUnavailableError).problem).toBe('unreachable')
    expect((error as AdminServerUnavailableError).cause).toBeInstanceOf(TypeError)
  })

  /** A fake network that never answers, but honors the request's abort like a real fetch. */
  const hangingFetch =
    (requests: Request[] = []) =>
    (input: RequestInfo | URL) => {
      const request = input as Request
      requests.push(request)
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason))
      })
    }

  it('says the admin server is unreachable when a read gets no answer in time', async () => {
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, {
      fetch: hangingFetch(),
      localNetworkAccessDenied: async () => false,
    })

    const result = admin.get('admin/members').catch((caught: unknown) => caught)
    await getClock().tickAsync(adminReadTimeoutMs)
    const error = await result
    expect(error).toBeInstanceOf(AdminServerUnavailableError)
    expect((error as AdminServerUnavailableError).problem).toBe('unreachable')
  })

  it('keeps the deadline running while the body is read', async () => {
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, {
      // Headers arrive at once; the body then stalls until the request is aborted, like a real fetch.
      fetch: async (input) => {
        const { signal } = input as Request
        const body = new ReadableStream({
          start: (controller) => signal.addEventListener('abort', () => controller.error(signal.reason)),
        })
        return new Response(body, { status: 200 })
      },
    })

    const response = await admin.get('admin/members')
    // Read the stream itself: happy-dom rewraps errors a real fetch body would reject with.
    const result = response
      .body!.getReader()
      .read()
      .catch((caught: unknown) => caught)
    await getClock().tickAsync(adminReadTimeoutMs)
    const error = await result
    expect(error).toBeInstanceOf(AdminServerUnavailableError)
    expect((error as AdminServerUnavailableError).problem).toBe('unreachable')
  })

  it('stops the deadline once the body is read', async () => {
    const { fetch, requests } = setup()
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    expect(await admin.get('admin/members').json()).toEqual({ ok: true })
    await getClock().tickAsync(adminReadTimeoutMs * 2)

    expect(requests[0].signal.aborted).toBe(false)
  })

  it('gives a write no timeout', async () => {
    const requests: Request[] = []
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch: hangingFetch(requests) })

    const settled = jest.fn()
    admin.post('admin/members', { json: {} }).then(settled, settled)
    await getClock().tickAsync(adminReadTimeoutMs * 10)
    expect(requests[0].signal.aborted).toBe(false)
    expect(settled).not.toHaveBeenCalled()
  })

  it('hands a write its response untouched, so a 204 stays one', async () => {
    const response = new Response(null, { status: 204 })
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch: async () => response })

    expect(await admin.delete('admin/domains/example.com')).toBe(response)
  })

  it('does not call a cancelled read unreachable', async () => {
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch: hangingFetch() })
    const controller = new AbortController()

    const result = admin.get('admin/members', { signal: controller.signal }).catch((caught: unknown) => caught)
    await getClock().tickAsync(1)
    controller.abort()
    const error = await result
    expect(error).not.toBeInstanceOf(AdminServerUnavailableError)
    expect((error as Error).name).toBe('AbortError')
  })

  it('says the browser blocks local network access when it does', async () => {
    const { fetch } = setup(() => null)
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, {
      fetch,
      localNetworkAccessDenied: async () => true,
    })

    const error = await admin.get('admin/members').catch((caught: unknown) => caught)
    expect((error as AdminServerUnavailableError).problem).toBe('local_network_access_denied')
  })

  it('never sends the pass outside the admin server, whatever the path says', async () => {
    const { fetch, requests } = setup()
    const admin = createAdminHttpClient(adminApiUrl, createPasses().source, { fetch })

    await expect(admin.get('https://evil.example/steal')).rejects.toThrow('not a URL')
    await expect(admin.get('HTTP://evil.example/steal')).rejects.toThrow('not a URL')
    await admin.get('//evil.example/steal')
    expect(requests.map((request) => new URL(request.url).origin)).toEqual(['http://admin.test'])
  })

  it('sends X-App-Version when the build has one', async () => {
    const saved = process.env.VITE_APP_VERSION
    process.env.VITE_APP_VERSION = '1.2.3'
    try {
      const { fetch, requests } = setup()
      await createAdminHttpClient(adminApiUrl, createPasses().source, { fetch }).get('admin/members')
      expect(requests[0].headers.get('x-app-version')).toBe('1.2.3')
    } finally {
      if (saved === undefined) {
        delete process.env.VITE_APP_VERSION
      } else {
        process.env.VITE_APP_VERSION = saved
      }
    }
  })
})

describe('isLocalNetworkAccessDenied', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'permissions')

  afterEach(() => {
    if (original) {
      Object.defineProperty(navigator, 'permissions', original)
    } else {
      delete (navigator as { permissions?: unknown }).permissions
    }
  })

  const stubPermissions = (query: () => Promise<{ state: string }>) =>
    Object.defineProperty(navigator, 'permissions', { value: { query }, configurable: true })

  it('reads a denied permission', async () => {
    stubPermissions(async () => ({ state: 'denied' }))
    expect(await isLocalNetworkAccessDenied()).toBe(true)
  })

  it('reads a granted or prompting permission as not denied', async () => {
    stubPermissions(async () => ({ state: 'prompt' }))
    expect(await isLocalNetworkAccessDenied()).toBe(false)
  })

  it("reads a browser that doesn't know the permission as not denied", async () => {
    stubPermissions(() => Promise.reject(new TypeError("'local-network-access' is not a valid permission name")))
    expect(await isLocalNetworkAccessDenied()).toBe(false)
  })
})

describe('retryAdminQuery', () => {
  it('never retries an admin server that did not answer', () => {
    expect(retryAdminQuery(0, new AdminServerUnavailableError('unreachable'))).toBe(false)
    expect(retryAdminQuery(0, new AdminServerUnavailableError('not_configured'))).toBe(false)
  })

  it('never retries a request the server refused with a 4xx', () => {
    expect(retryAdminQuery(0, new AdminApiError(422, 'VALIDATION', {}))).toBe(false)
    expect(retryAdminQuery(0, new AdminApiError(403, 'ADMIN_REQUIRED', {}))).toBe(false)
    expect(retryAdminQuery(0, new AdminApiError(503, '503', {}))).toBe(true)
  })

  it('retries other errors up to three times', () => {
    expect(retryAdminQuery(0, new Error('boom'))).toBe(true)
    expect(retryAdminQuery(2, new Error('boom'))).toBe(true)
    expect(retryAdminQuery(3, new Error('boom'))).toBe(false)
  })
})

describe('setAdminQueryDefaults', () => {
  const countAttempts = async (queryKey: string[], error: Error) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
    setAdminQueryDefaults(queryClient)
    let attempts = 0
    const fetched = queryClient
      .fetchQuery({
        queryKey,
        queryFn: async () => {
          attempts++
          throw error
        },
      })
      .catch(() => {})
    // Retry delays run on the suite's fake clock.
    await getClock().runAllAsync()
    await fetched
    return attempts
  }

  it('asks an unreachable admin server once for any admin read', async () => {
    expect(await countAttempts(['admin', 'anything'], new AdminServerUnavailableError('unreachable'))).toBe(1)
  })

  it('retries other failures of an admin read three times', async () => {
    expect(await countAttempts(['admin', 'anything'], new Error('boom'))).toBe(4)
  })

  it('leaves reads outside the admin keys alone', async () => {
    expect(await countAttempts(['other'], new Error('boom'))).toBe(1)
  })
})
