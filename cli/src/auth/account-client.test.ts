/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sessionRejectedCode } from '../../../shared/session-rejected.ts'
import { cliVersion } from '../version.ts'
import { appVersionGateResponse } from '../update/test-fixtures.ts'
import { AppVersionUnsupportedError, resetAppVersionRejectionForTesting } from '../update/version-gate.ts'
import type { AccountFetch, CliAuth, DeviceGrantPresentation, SessionCredential } from '../provider-runtime/types.ts'
import { authConfigPath, keyStorePath } from '../paths.ts'
import { deviceBindHkdfInfo, ecdhKeyAlgorithm, type SealedBindNonce } from '../../../shared/e2ee-types.ts'
import { generateKeyPair, generateMlKemKeyPair, uint8ArrayToBase64 } from '../../../shared/sync/crypto/primitives.ts'
import { createDeviceKeys } from '../sync/device-keys.ts'
import { loadAuthConfig, resolveAccountCredential, storeAuthConfig } from './token-store.ts'
import { createAccountActions, ensureRegisteredSession, type CliDeviceMetadata } from './account-client.ts'

const metadata: CliDeviceMetadata = { deviceName: 'Workstation' }
const credential = (): SessionCredential => ({
  type: 'session',
  backendUrl: 'https://api.test/v1',
  bearer: 'signed.jwt',
  deviceId: 'cli-00000000-0000-4000-8000-000000000001',
  userCacheSecret: Uint8Array.from({ length: 32 }, (_, index) => index),
})

let home: string
const previousHome = process.env.THUNDERBOLT_HOME

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'tb-account-client-'))
  process.env.THUNDERBOLT_HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.THUNDERBOLT_HOME
  else process.env.THUNDERBOLT_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

/** Returns a fetch fake that records requests and dispenses scripted responses. */
const scriptedFetch = (responses: readonly (() => Response)[]) => {
  const requests: { readonly input: Parameters<AccountFetch>[0]; readonly init?: RequestInit }[] = []
  const fetchFn: AccountFetch = async (input, init) => {
    requests.push({ input, init })
    const response = responses[requests.length - 1]
    if (!response) throw new Error('unexpected account request')
    return response()
  }
  return { fetchFn, requests }
}

const registeredResponse = (deviceId = credential().deviceId): Response =>
  Response.json({ deviceId, state: 'registered' })

describe('ensureRegisteredSession', () => {
  it('sends the exact bodyless registration request and persists registered state', async () => {
    const session = credential()
    const { fetchFn, requests } = scriptedFetch([() => registeredResponse()])

    const result = await ensureRegisteredSession(session, metadata, fetchFn)

    expect(result).toEqual(session)
    expect(requests).toHaveLength(1)
    expect(String(requests[0]?.input)).toBe('https://api.test/v1/account/devices/cli')
    expect(requests[0]?.init?.method).toBe('PUT')
    expect(requests[0]?.init?.body).toBeUndefined()
    expect(requests[0]?.init?.redirect).toBe('error')
    expect(Object.fromEntries(new Headers(requests[0]?.init?.headers).entries())).toEqual({
      authorization: 'Bearer signed.jwt',
      'x-app-version': cliVersion,
      'x-device-id': 'cli-00000000-0000-4000-8000-000000000001',
      'x-device-name': 'Workstation',
    })
    expect(await loadAuthConfig()).toEqual({
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    })
  })

  it('registers a migrated legacy session on its first managed use', async () => {
    await writeFile(authConfigPath(), JSON.stringify({ token: 'legacy.jwt', cloudUrl: 'https://legacy.test/v1' }))
    const migrated = await resolveAccountCredential({ THUNDERBOLT_HOME: home })
    if (migrated?.type !== 'session') throw new Error('expected migrated session')
    const { fetchFn, requests } = scriptedFetch([() => registeredResponse(migrated.deviceId)])

    const registered = await ensureRegisteredSession(migrated, metadata, fetchFn)

    expect(registered.deviceId).toBe(migrated.deviceId)
    expect(requests).toHaveLength(1)
    expect(await loadAuthConfig()).toMatchObject({
      deviceId: migrated.deviceId,
      registration: 'registered',
      bearer: 'legacy.jwt',
    })
  })

  it('idempotently touches an already registered session on every managed startup', async () => {
    const session = credential()
    await storeAuthConfig({
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    })
    const { fetchFn, requests } = scriptedFetch([() => registeredResponse(), () => registeredResponse()])

    await ensureRegisteredSession(session, metadata, fetchFn)
    await ensureRegisteredSession(session, metadata, fetchFn)

    expect(requests).toHaveLength(2)
    expect(new Headers(requests[0]?.init?.headers).get('x-device-id')).toBe(session.deviceId)
    expect(new Headers(requests[1]?.init?.headers).get('x-device-id')).toBe(session.deviceId)
  })

  it('retains an existing registered credential when a touch response is lost', async () => {
    const session = credential()
    const registered: CliAuth = {
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    }
    await storeAuthConfig(registered)
    const fetchFn: AccountFetch = async () => {
      throw new Error('connection reset after server commit')
    }

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toMatchObject({
      code: 'network',
    })
    expect(await loadAuthConfig()).toEqual(registered)
  })

  it.each([
    ['caller cancellation', (controller: AbortController) => controller.abort(), 'AbortError'],
    [
      'caller deadline',
      (controller: AbortController) => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      'TimeoutError',
    ],
  ] as const)(
    'settles a never-resolving registration on %s while retaining installation metadata',
    async (_name, abort, errorName) => {
      const controller = new AbortController()
      const requestStarted = Promise.withResolvers<void>()
      const fetchFn: AccountFetch = async () => {
        requestStarted.resolve()
        return new Promise<Response>(() => {})
      }
      const pending = ensureRegisteredSession(credential(), metadata, fetchFn, controller.signal)
      await requestStarted.promise
      abort(controller)

      await expect(pending).rejects.toMatchObject({ name: errorName })
      expect(await loadAuthConfig()).toMatchObject({
        deviceId: credential().deviceId,
        userCacheSecret: Buffer.from(credential().userCacheSecret).toString('hex'),
        registration: 'authentication-required',
        bearer: null,
      })
    },
  )

  it('clears only the rejected bearer on a definitive 401', async () => {
    const session = credential()
    await storeAuthConfig({
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    })
    const { fetchFn } = scriptedFetch([() => Response.json({ code: sessionRejectedCode }, { status: 401 })])

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-required',
    })
    expect(await loadAuthConfig()).toEqual({
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'authentication-required',
      bearer: null,
    })
  })

  it.each([
    ['a 401 without the session code', () => Response.json({ error: 'proxy_auth_required' }, { status: 401 })],
    ['an edge proxy 401 page', () => new Response('<html>401 proxy</html>', { status: 401 })],
    ['a 403 that is not a device conflict', () => Response.json({ code: 'ORIGIN_NOT_ALLOWED' }, { status: 403 })],
  ] as const)('keeps the stored session after %s', async (_case, response) => {
    const session = credential()
    const registered: CliAuth = {
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    }
    await storeAuthConfig(registered)
    const { fetchFn } = scriptedFetch([response])

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-rejected',
    })
    expect(await loadAuthConfig()).toEqual(registered)
  })

  it('keeps the stored bearer when the backend rejects a different, newer bearer', async () => {
    const stored = credential()
    const registered: CliAuth = {
      version: 2,
      backendUrl: stored.backendUrl,
      deviceId: stored.deviceId,
      userCacheSecret: Buffer.from(stored.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: stored.bearer,
    }
    await storeAuthConfig(registered)
    const { fetchFn } = scriptedFetch([() => Response.json({ code: sessionRejectedCode }, { status: 401 })])

    await expect(
      ensureRegisteredSession({ ...stored, bearer: 'new.login.jwt' }, metadata, fetchFn),
    ).rejects.toMatchObject({ code: 'authentication-required' })
    expect(await loadAuthConfig()).toEqual(registered)
  })

  it('rotates a revoked device ID and cache secret once before registering', async () => {
    const session = credential()
    const { fetchFn, requests } = scriptedFetch([
      () => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }),
      () => {
        const rotatedId = new Headers(requests[1]?.init?.headers).get('x-device-id')
        return Response.json({ deviceId: rotatedId, state: 'registered' })
      },
    ])

    const rotated = await ensureRegisteredSession(session, metadata, fetchFn)

    expect(requests).toHaveLength(2)
    expect(rotated.deviceId).toMatch(/^cli-[0-9a-f-]{36}$/)
    expect(rotated.deviceId).not.toBe(session.deviceId)
    expect(rotated.userCacheSecret).toHaveLength(32)
    expect(rotated.userCacheSecret).not.toEqual(session.userCacheSecret)
    expect(new Headers(requests[1]?.init?.headers).get('x-device-id')).toBe(rotated.deviceId)
    expect(await loadAuthConfig()).toMatchObject({
      deviceId: rotated.deviceId,
      userCacheSecret: Buffer.from(rotated.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    })
  })

  it('rotates the installation once when switching accounts on the same backend', async () => {
    const previous = credential()
    await storeAuthConfig({
      version: 2,
      backendUrl: previous.backendUrl,
      deviceId: previous.deviceId,
      userCacheSecret: Buffer.from(previous.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: 'previous-account-session',
    })
    const session = { ...previous, bearer: 'new-account-session' }
    const { fetchFn, requests } = scriptedFetch([
      () => Response.json({ code: 'DEVICE_ID_TAKEN' }, { status: 409 }),
      () => {
        const rotatedId = new Headers(requests[1]?.init?.headers).get('x-device-id')
        return Response.json({ deviceId: rotatedId, state: 'registered' })
      },
    ])

    const registered = await ensureRegisteredSession(session, metadata, fetchFn)

    expect(requests).toHaveLength(2)
    expect(registered.deviceId).not.toBe(previous.deviceId)
    expect(registered.userCacheSecret).not.toEqual(previous.userCacheSecret)
    expect(await loadAuthConfig()).toMatchObject({
      deviceId: registered.deviceId,
      registration: 'registered',
      bearer: 'new-account-session',
    })
  })

  it('never rotates or retries more than once for repeated tombstone responses', async () => {
    const session = credential()
    const disconnected = () => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 })
    const { fetchFn, requests } = scriptedFetch([disconnected, disconnected])

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toMatchObject({
      code: 'device-disconnected',
    })

    expect(requests).toHaveLength(2)
    expect(new Headers(requests[1]?.init?.headers).get('x-device-id')).not.toBe(session.deviceId)
    expect(await loadAuthConfig()).toMatchObject({
      registration: 'authentication-required',
      bearer: null,
    })
  })

  it('requires a new login when the rotated device ID is also taken', async () => {
    const taken = () => Response.json({ code: 'DEVICE_ID_TAKEN' }, { status: 409 })
    const { fetchFn, requests } = scriptedFetch([taken, taken])

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-required',
    })

    expect(requests).toHaveLength(2)
    expect(await loadAuthConfig()).toMatchObject({ registration: 'authentication-required', bearer: null })
  })

  it('requires a new login when a proxy 401 refuses the rotated installation', async () => {
    const session = credential()
    await storeAuthConfig({
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    })
    const { fetchFn } = scriptedFetch([
      () => Response.json({ code: 'DEVICE_ID_TAKEN' }, { status: 409 }),
      () => new Response('<html>401 proxy</html>', { status: 401 }),
    ])

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-required',
    })
    expect(await loadAuthConfig()).toMatchObject({ registration: 'authentication-required', bearer: null })
  })

  it('rejects an insecure registration URL before sending or persisting credentials', async () => {
    const session = { ...credential(), backendUrl: 'https://api.example.test/v1?source=cli' }
    const { fetchFn, requests } = scriptedFetch([() => registeredResponse()])

    await expect(ensureRegisteredSession(session, metadata, fetchFn)).rejects.toThrow('insecure')

    expect(requests).toEqual([])
    expect(await loadAuthConfig()).toBeNull()
  })
})

describe('createAccountActions', () => {
  it('runs web login with a PAT, registers, then reports success through the presentation', async () => {
    const existing: CliAuth = {
      version: 2,
      backendUrl: 'https://api.test/v1',
      deviceId: credential().deviceId,
      userCacheSecret: 'ab'.repeat(32),
      registration: 'authentication-required',
      bearer: null,
    }
    await storeAuthConfig(existing)
    const requests: { readonly input: Parameters<AccountFetch>[0]; readonly init?: RequestInit }[] = []
    const events: string[] = []
    const statuses: string[] = []
    const verifications: Parameters<DeviceGrantPresentation['showVerification']>[0][] = []
    const presentation: DeviceGrantPresentation = {
      showVerification: (value) => {
        events.push('verification')
        verifications.push(value)
      },
      showStatus: (status) => {
        events.push(status)
        statuses.push(status)
      },
    }
    const fetchFn: AccountFetch = async (input, init) => {
      requests.push({ input, init })
      if (requests.length === 1) {
        return Response.json({
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        })
      }
      if (requests.length === 2) {
        return new Response(null, { status: 200, headers: { 'set-auth-token': 'new.signed.jwt' } })
      }
      events.push('registration')
      const deviceId = new Headers(init?.headers).get('x-device-id')
      return Response.json({ deviceId, state: 'registered' })
    }
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn,
      patToken: 'pat-from-environment',
    })

    const result = await actions.login(presentation)

    expect(requests.map(({ input }) => String(input))).toEqual([
      'https://api.test/v1/api/auth/device/code',
      'https://api.test/v1/api/auth/device/token',
      'https://api.test/v1/account/devices/cli',
    ])
    expect(verifications[0]).toMatchObject({
      verificationUrl: 'https://app.test/device',
      userCode: 'ABCD-EFGH',
    })
    expect(statuses).toEqual(['waiting', 'success'])
    expect(result).toEqual({
      ...existing,
      registration: 'registered',
      bearer: 'new.signed.jwt',
    })
    expect(await loadAuthConfig()).toEqual(result)
  })

  it('chooses installation identity from post-approval auth instead of a stale pre-grant snapshot', async () => {
    const authA: CliAuth = {
      version: 2,
      backendUrl: 'https://api.test/v1',
      deviceId: 'cli-00000000-0000-4000-8000-000000000001',
      userCacheSecret: 'aa'.repeat(32),
      registration: 'authentication-required',
      bearer: null,
    }
    const authB: CliAuth = {
      ...authA,
      deviceId: 'cli-00000000-0000-4000-8000-000000000002',
      userCacheSecret: 'bb'.repeat(32),
    }
    await storeAuthConfig(authA)
    let request = 0
    let registeredDeviceId: string | null = null
    const readRegisteredDeviceId = (): string | null => registeredDeviceId
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn: async (_input, init) => {
        request += 1
        if (request === 1) {
          await storeAuthConfig(authB)
          return Response.json({
            device_code: 'device-code',
            user_code: 'ABCD-EFGH',
            verification_uri: 'https://app.test/device',
            verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
            interval: 0,
            expires_in: 300,
          })
        }
        if (request === 2) {
          return new Response(null, { status: 200, headers: { 'set-auth-token': 'new-session' } })
        }
        registeredDeviceId = new Headers(init?.headers).get('x-device-id')
        return Response.json({ deviceId: registeredDeviceId, state: 'registered' })
      },
    })

    const registered = await actions.login({ showVerification: () => {}, showStatus: () => {} })

    expect(readRegisteredDeviceId()).toBe(authB.deviceId)
    expect(registered).toMatchObject({
      deviceId: authB.deviceId,
      userCacheSecret: authB.userCacheSecret,
      bearer: 'new-session',
    })
  })

  it('does not persist usable auth when bound login registration fails', async () => {
    const responses = [
      () =>
        Response.json({
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        }),
      () => new Response(null, { status: 200, headers: { 'set-auth-token': 'new.signed.jwt' } }),
      () => Response.json({ error: 'Unavailable' }, { status: 503 }),
    ]
    const fetchFn: AccountFetch = async () => {
      const next = responses.shift()
      if (!next) throw new Error('unexpected request replay')
      return next()
    }
    const presentation: DeviceGrantPresentation = { showVerification: () => {}, showStatus: () => {} }
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn,
    })

    await expect(actions.login(presentation)).rejects.toMatchObject({ code: 'network' })

    const stored = await loadAuthConfig()
    expect(stored).toMatchObject({
      registration: 'authentication-required',
      bearer: null,
      backendUrl: 'https://api.test/v1',
    })
    expect(stored?.deviceId).toMatch(/^cli-[0-9a-f-]{36}$/)
    expect(stored?.userCacheSecret).toMatch(/^[0-9a-f]{64}$/)
  })

  it('reuses a fresh installation identity after the server commits registration but the response is lost', async () => {
    const registrationIds: string[] = []
    const registrationSecrets: string[] = []
    let requestIndex = 0
    const fetchFn: AccountFetch = async (_input, init) => {
      requestIndex += 1
      if (requestIndex === 1 || requestIndex === 4) {
        return Response.json({
          device_code: `device-code-${requestIndex}`,
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        })
      }
      if (requestIndex === 2 || requestIndex === 5) {
        return new Response(null, { status: 200, headers: { 'set-auth-token': `session-${requestIndex}` } })
      }

      const deviceId = new Headers(init?.headers).get('x-device-id')
      if (deviceId === null) throw new Error('registration request missing device id')
      registrationIds.push(deviceId)
      registrationSecrets.push((await loadAuthConfig())?.userCacheSecret ?? '')
      if (requestIndex === 3) throw new Error('response lost after registration commit')
      return Response.json({ deviceId, state: 'registered' })
    }
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn,
    })
    const presentation: DeviceGrantPresentation = { showVerification: () => {}, showStatus: () => {} }

    await expect(actions.login(presentation)).rejects.toMatchObject({
      code: 'network',
    })
    expect(await loadAuthConfig()).toMatchObject({ registration: 'authentication-required', bearer: null })
    const pending = await loadAuthConfig()
    if (pending === null) throw new Error('registration failure must retain pending installation metadata')

    const registered = await actions.login(presentation)

    expect(registrationIds).toEqual([pending.deviceId, pending.deviceId])
    expect(registrationSecrets).toEqual([pending.userCacheSecret, pending.userCacheSecret])
    expect(registered).toMatchObject({
      deviceId: pending.deviceId,
      userCacheSecret: pending.userCacheSecret,
      registration: 'registered',
      bearer: 'session-5',
    })
  })

  it('bounds post-approval registration without shortening human approval and reuses the pending installation', async () => {
    const registrationStarted = Promise.withResolvers<void>()
    const registrationIds: string[] = []
    const registrationSecrets: string[] = []
    let loginAttempt = 0
    let requestInAttempt = 0
    const fetchFn: AccountFetch = async (_input, init) => {
      requestInAttempt += 1
      if (requestInAttempt === 1) {
        loginAttempt += 1
        return Response.json({
          device_code: `device-code-${loginAttempt}`,
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        })
      }
      if (requestInAttempt === 2) {
        return new Response(null, { status: 200, headers: { 'set-auth-token': `session-${loginAttempt}` } })
      }

      requestInAttempt = 0
      const deviceId = new Headers(init?.headers).get('x-device-id')
      if (deviceId === null) throw new Error('registration request missing device id')
      registrationIds.push(deviceId)
      registrationSecrets.push((await loadAuthConfig())?.userCacheSecret ?? '')
      if (loginAttempt === 1) {
        registrationStarted.resolve()
        return new Promise<Response>(() => {})
      }
      return Response.json({ deviceId, state: 'registered' })
    }
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn,
    })
    const presentation: DeviceGrantPresentation = { showVerification: () => {}, showStatus: () => {} }
    const registrationDeadline = new AbortController()

    const first = actions.login(presentation, registrationDeadline.signal)
    await registrationStarted.promise
    registrationDeadline.abort(new DOMException('registration deadline', 'TimeoutError'))
    await expect(first).rejects.toMatchObject({ name: 'TimeoutError' })
    const pending = await loadAuthConfig()
    if (pending === null) throw new Error('registration timeout must retain pending installation metadata')
    expect(pending).toMatchObject({ registration: 'authentication-required', bearer: null })

    const registered = await actions.login(presentation)

    expect(registrationIds).toEqual([pending.deviceId, pending.deviceId])
    expect(registrationSecrets).toEqual([pending.userCacheSecret, pending.userCacheSecret])
    expect(registered).toMatchObject({
      deviceId: pending.deviceId,
      userCacheSecret: pending.userCacheSecret,
      registration: 'registered',
      bearer: 'session-2',
    })
  })

  it('retains a fresh pending installation after a malformed successful registration response', async () => {
    const responses = [
      () =>
        Response.json({
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        }),
      () => new Response(null, { status: 200, headers: { 'set-auth-token': 'new.signed.jwt' } }),
      () => Response.json({ deviceId: 'wrong-device', state: 'registered' }),
    ]
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn: async () => {
        const response = responses.shift()
        if (!response) throw new Error('unexpected request replay')
        return response()
      },
    })

    await expect(actions.login({ showVerification: () => {}, showStatus: () => {} })).rejects.toMatchObject({
      code: 'authentication-required',
    })
    expect(await loadAuthConfig()).toMatchObject({ registration: 'authentication-required', bearer: null })
  })

  it('logs out a stored web session even while a PAT remains effective', async () => {
    const existing: CliAuth = {
      version: 2,
      backendUrl: 'https://api.test/v1',
      deviceId: credential().deviceId,
      userCacheSecret: 'ab'.repeat(32),
      registration: 'registered',
      bearer: 'stored.signed.jwt',
    }
    const requests: { readonly input: Parameters<AccountFetch>[0]; readonly init?: RequestInit }[] = []
    await storeAuthConfig(existing)
    const actions = createAccountActions({
      backendUrl: 'https://api.test/v1',
      metadata,
      fetchFn: async (input, init) => {
        requests.push({ input, init })
        return new Response(null, { status: 204 })
      },
      patToken: 'pat-from-environment',
    })

    const result = await actions.logout({ showVerification: () => {}, showStatus: () => {} })

    expect(result).toBe('logged-out')
    expect(requests).toHaveLength(1)
    expect(new Headers(requests[0]?.init?.headers).get('authorization')).toBe('Bearer stored.signed.jwt')
    expect(await loadAuthConfig()).toBeNull()
  })

  it.each([204, 401] as const)(
    'does not let a delayed authoritative %s for session A mutate newer session B',
    async (status) => {
      const authA: CliAuth = {
        version: 2,
        backendUrl: 'https://api.test/v1',
        deviceId: 'cli-00000000-0000-4000-8000-000000000001',
        userCacheSecret: 'aa'.repeat(32),
        registration: 'registered',
        bearer: 'session-a',
      }
      const authB: CliAuth = {
        ...authA,
        deviceId: 'cli-00000000-0000-4000-8000-000000000002',
        userCacheSecret: 'bb'.repeat(32),
        bearer: 'session-b',
      }
      await storeAuthConfig(authA)
      const requestStarted = Promise.withResolvers<void>()
      const releaseResponse = Promise.withResolvers<void>()
      const actions = createAccountActions({
        backendUrl: 'https://api.test/v1',
        metadata,
        fetchFn: async () => {
          requestStarted.resolve()
          await releaseResponse.promise
          return status === 401
            ? Response.json({ code: sessionRejectedCode }, { status })
            : new Response(null, { status })
        },
      })

      const logout = actions.logout({ showVerification: () => {}, showStatus: () => {} })
      await requestStarted.promise
      await storeAuthConfig(authB)
      releaseResponse.resolve()
      await logout

      expect(await loadAuthConfig()).toEqual(authB)
    },
  )
})

describe('ensureRegisteredSession app-version gate', () => {
  afterEach(resetAppVersionRejectionForTesting)

  it('rejects with the update message and keeps the stored session', async () => {
    const session = credential()
    const registered: CliAuth = {
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    }
    await storeAuthConfig(registered)
    const { fetchFn, requests } = scriptedFetch([() => appVersionGateResponse('9.0.0')])

    const failure = ensureRegisteredSession(session, metadata, fetchFn)

    await expect(failure).rejects.toBeInstanceOf(AppVersionUnsupportedError)
    await expect(failure).rejects.toMatchObject({ minAppVersion: '9.0.0' })
    expect(requests).toHaveLength(1)
    expect(await loadAuthConfig()).toEqual(registered)
  })
})

describe('the CLI key file follows the installation', () => {
  const storeRegistered = async (session = credential()): Promise<CliAuth> => {
    const registered: CliAuth = {
      version: 2,
      backendUrl: session.backendUrl,
      deviceId: session.deviceId,
      userCacheSecret: Buffer.from(session.userCacheSecret).toString('hex'),
      registration: 'registered',
      bearer: session.bearer,
    }
    await storeAuthConfig(registered)
    await createDeviceKeys().keys.storePrimaryKeyId('0')
    expect(existsSync(keyStorePath())).toBe(true)
    return registered
  }

  const probeResponse = (request: Request) => {
    expect(request.url).toBe('https://api.test/v1/api/auth/get-session')
    expect(request.headers.get('x-device-id')).toBe(credential().deviceId)
    expect(request.headers.get('authorization')).toBeNull()
  }

  /** Answers the registration with a 401 and the revocation probe with `probe`. */
  const rejectedThenProbe = (probe: () => Response) => {
    const probes: Request[] = []
    const { fetchFn, requests } = scriptedFetch([
      () => Response.json({ code: sessionRejectedCode }, { status: 401 }),
      probe,
    ])
    const probing: AccountFetch = async (input, init) => {
      if (requests.length === 1) probes.push(new Request(String(input), init))
      return fetchFn(input, init)
    }
    return { fetchFn: probing, probes, requests }
  }

  it('deletes the keys and the sign-in when a 401 is followed by a positive revocation probe', async () => {
    await storeRegistered()
    const { fetchFn, probes } = rejectedThenProbe(() => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }))

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn)).rejects.toMatchObject({
      code: 'device-disconnected',
    })

    probeResponse(probes[0] as Request)
    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
  })

  it('keeps the keys and only clears the bearer when the probe does not name a revocation', async () => {
    await storeRegistered()
    const { fetchFn, requests } = rejectedThenProbe(() => Response.json({ code: sessionRejectedCode }, { status: 401 }))

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-required',
    })

    expect(requests).toHaveLength(2)
    expect(existsSync(keyStorePath())).toBe(true)
    expect(await loadAuthConfig()).toMatchObject({ registration: 'authentication-required', bearer: null })
  })

  it('keeps the keys when the probe itself fails', async () => {
    await storeRegistered()
    const { fetchFn } = rejectedThenProbe(() => {
      throw new TypeError('offline')
    })

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-required',
    })

    expect(existsSync(keyStorePath())).toBe(true)
  })

  it('deletes the keys when a DEVICE_ID_TAKEN answer rotates the installation', async () => {
    await storeRegistered()
    const { fetchFn, requests } = scriptedFetch([
      () => Response.json({ code: 'DEVICE_ID_TAKEN' }, { status: 409 }),
      () =>
        Response.json({ deviceId: new Headers(requests[1]?.init?.headers).get('x-device-id'), state: 'registered' }),
    ])

    await ensureRegisteredSession({ ...credential(), bearer: 'other-account-session' }, metadata, fetchFn)

    expect(existsSync(keyStorePath())).toBe(false)
  })

  it('deletes the keys when a disconnected answer rotates the installation', async () => {
    await storeRegistered()
    const { fetchFn, requests } = scriptedFetch([
      () => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }),
      () =>
        Response.json({ deviceId: new Headers(requests[1]?.init?.headers).get('x-device-id'), state: 'registered' }),
    ])

    await ensureRegisteredSession(credential(), metadata, fetchFn)

    expect(existsSync(keyStorePath())).toBe(false)
  })

  /** Mirror of the server's seal (`backend/src/lib/device-bind.ts`), so the proof path runs against real crypto. */
  const sealBindNonce = async (devicePublicKey: CryptoKey, nonce: string): Promise<SealedBindNonce> => {
    const ephemeral = await crypto.subtle.generateKey(ecdhKeyAlgorithm, false, ['deriveBits'])
    const ephemeralRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey))
    const shared = await crypto.subtle.deriveBits(
      { name: ecdhKeyAlgorithm.name, public: devicePublicKey },
      ephemeral.privateKey,
      256,
    )
    const hkdfKey = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
    const sealingKey = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: ephemeralRaw, info: new TextEncoder().encode(deviceBindHkdfInfo) },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    )
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, sealingKey, new TextEncoder().encode(nonce))
    return {
      ephemeral_public_key: uint8ArrayToBase64(ephemeralRaw),
      iv: uint8ArrayToBase64(iv),
      ciphertext: uint8ArrayToBase64(new Uint8Array(ciphertext)),
    }
  }

  /** Stores a real key pair and returns the public half the "server" seals challenges to. */
  const storePair = async (): Promise<CryptoKey> => {
    const { privateKey, publicKey } = await generateKeyPair(true)
    const mlkem = generateMlKemKeyPair()
    await createDeviceKeys().keys.storeKeyPair(privateKey, publicKey, mlkem.publicKey, mlkem.secretKey)
    return publicKey
  }

  const proofRequiredResponse = (): Response => Response.json({ code: 'DEVICE_KEY_PROOF_REQUIRED' }, { status: 409 })

  const nonceHeader = (request: { readonly init?: RequestInit } | undefined): string | null =>
    new Headers(request?.init?.headers).get('x-device-bind-nonce')

  it('answers a key-proof request with the opened nonce and keeps the keys', async () => {
    await storeRegistered()
    const publicKey = await storePair()
    const sealed = await sealBindNonce(publicKey, 'the-nonce')
    const scripted = scriptedFetch([
      () => proofRequiredResponse(),
      () => Response.json({ sealed, expires_at: new Date().toISOString() }),
      () => registeredResponse(),
    ])

    await ensureRegisteredSession(credential(), metadata, scripted.fetchFn)

    expect(scripted.requests.map((request) => String(request.input))).toEqual([
      'https://api.test/v1/account/devices/cli',
      'https://api.test/v1/devices/me/bind-challenge',
      'https://api.test/v1/account/devices/cli',
    ])
    expect(nonceHeader(scripted.requests[0])).toBeNull()
    expect(nonceHeader(scripted.requests[2])).toBe('the-nonce')
    expect(existsSync(keyStorePath())).toBe(true)
    expect((await createDeviceKeys().keys.getKeyPair()) !== null).toBe(true)
  })

  it('stops after a second key-proof refusal and keeps the keys', async () => {
    await storeRegistered()
    const publicKey = await storePair()
    const sealed = await sealBindNonce(publicKey, 'the-nonce')
    const { fetchFn, requests } = scriptedFetch([
      () => proofRequiredResponse(),
      () => Response.json({ sealed, expires_at: new Date().toISOString() }),
      () => proofRequiredResponse(),
    ])

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn)).rejects.toMatchObject({
      code: 'authentication-rejected',
    })

    expect(requests).toHaveLength(3)
    expect((await createDeviceKeys().keys.getKeyPair()) !== null).toBe(true)
  })

  it('deletes the keys and registers a fresh id when there is no key pair to prove with', async () => {
    await storeRegistered()
    const { fetchFn, requests } = scriptedFetch([
      () => proofRequiredResponse(),
      () =>
        Response.json({ deviceId: new Headers(requests[1]?.init?.headers).get('x-device-id'), state: 'registered' }),
    ])

    const result = await ensureRegisteredSession(credential(), metadata, fetchFn)

    expect(requests).toHaveLength(2)
    expect(result.deviceId).not.toBe(credential().deviceId)
    expect(result.deviceId).toStartWith('cli-')
    expect(existsSync(keyStorePath())).toBe(false)
  })

  it('deletes the keys and registers a fresh id when the pair cannot open the challenge', async () => {
    await storeRegistered()
    await storePair()
    const foreign = await generateKeyPair()
    const sealed = await sealBindNonce(foreign.publicKey, 'the-nonce')
    const { fetchFn, requests } = scriptedFetch([
      () => proofRequiredResponse(),
      () => Response.json({ sealed, expires_at: new Date().toISOString() }),
      () =>
        Response.json({ deviceId: new Headers(requests[2]?.init?.headers).get('x-device-id'), state: 'registered' }),
    ])

    const result = await ensureRegisteredSession(credential(), metadata, fetchFn)

    expect(requests).toHaveLength(3)
    expect(result.deviceId).not.toBe(credential().deviceId)
    expect(existsSync(keyStorePath())).toBe(false)
  })

  /** Runs a full `/login` whose registration PUTs are answered by `register`. */
  const loginWith = async (
    register: (init: RequestInit | undefined, call: number) => Response,
    sealed?: SealedBindNonce,
  ) => {
    let registrations = 0
    let calls = 0
    const fetchFn: AccountFetch = async (input, init) => {
      calls += 1
      if (calls === 1) {
        return Response.json({
          device_code: 'device-code',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://app.test/device',
          verification_uri_complete: 'https://app.test/device?user_code=ABCD-EFGH',
          interval: 0,
          expires_in: 300,
        })
      }
      if (calls === 2) return new Response(null, { status: 200, headers: { 'set-auth-token': 'new.signed.jwt' } })
      if (String(input).endsWith('/account/devices/cli')) {
        registrations += 1
        return register(init, registrations)
      }
      return Response.json({ sealed, expires_at: new Date().toISOString() })
    }
    const presentation: DeviceGrantPresentation = { showVerification: () => {}, showStatus: () => {} }
    await createAccountActions({ backendUrl: 'https://api.test/v1', metadata, fetchFn }).login(presentation)
  }
  const registeredFor = (init: RequestInit | undefined): Response =>
    Response.json({ deviceId: new Headers(init?.headers).get('x-device-id'), state: 'registered' })

  it('keeps the keys on /login when the stored device id is reused and the proof is answered', async () => {
    await storeRegistered()
    const publicKey = await storePair()
    const sealed = await sealBindNonce(publicKey, 'login-nonce')

    await loginWith((init, call) => (call === 1 ? proofRequiredResponse() : registeredFor(init)), sealed)

    expect((await loadAuthConfig())?.deviceId).toBe(credential().deviceId)
    expect((await createDeviceKeys().keys.getKeyPair()) !== null).toBe(true)
  })

  it('deletes the keys on /login when it mints a new device id', async () => {
    await createDeviceKeys().keys.storePrimaryKeyId('0')
    let keysGoneAtRegistration = false

    await loginWith((init) => {
      keysGoneAtRegistration = !existsSync(keyStorePath())
      return registeredFor(init)
    })

    expect(keysGoneAtRegistration).toBe(true)
  })

  it('deletes the keys on /login when the reused id binds without a proof', async () => {
    await storeRegistered()

    await loginWith((init) => registeredFor(init))

    expect((await loadAuthConfig())?.deviceId).toBe(credential().deviceId)
    expect(existsSync(keyStorePath())).toBe(false)
  })

  it('keeps the keys when another login replaced the sign-in while the registration was in flight', async () => {
    const stale = await storeRegistered()
    const fetchFn: AccountFetch = async () => {
      await storeAuthConfig({ ...stale, deviceId: 'cli-00000000-0000-4000-8000-0000000000aa' })
      return registeredResponse()
    }

    await expect(ensureRegisteredSession(credential(), metadata, fetchFn, undefined, stale, true)).rejects.toMatchObject({
      code: 'authentication-required',
    })

    expect(existsSync(keyStorePath())).toBe(true)
  })

  it('does not touch the keys on a plain registration touch', async () => {
    await storeRegistered()
    const { fetchFn } = scriptedFetch([() => registeredResponse()])

    await ensureRegisteredSession(credential(), metadata, fetchFn)

    expect(existsSync(keyStorePath())).toBe(true)
  })
})
