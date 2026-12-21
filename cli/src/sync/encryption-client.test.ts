/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { appVersionGateResponse } from '../update/test-fixtures.ts'
import { AppVersionUnsupportedError, resetAppVersionRejectionForTesting } from '../update/version-gate.ts'
import { cliVersion } from '../version.ts'
import {
  BackendNetworkError,
  BackendRequestError,
  cancelPending,
  createBackendClient,
  fetchMyEnvelope,
  getSessionUserId,
  registerDevice,
} from './encryption-client.ts'

const identity = {
  backendUrl: 'https://api.test/v1',
  bearer: 'signed.jwt',
  deviceId: 'cli-1',
  deviceName: 'Thunderbolt CLI',
}

const recording = (respond: () => Response) => {
  const requests: Request[] = []
  const fetchFn: AccountFetch = async (input, init) => {
    requests.push(new Request(String(input), init))
    return respond()
  }
  return { fetchFn, requests }
}

afterEach(resetAppVersionRejectionForTesting)

describe('createBackendClient', () => {
  it('sends the bearer, device headers and app version on a GET', async () => {
    const { fetchFn, requests } = recording(() => Response.json({ trusted: true, wrappedCK: 'ck', attestation: null }))

    const envelope = await fetchMyEnvelope(createBackendClient(identity, fetchFn))

    expect(envelope.wrappedCK).toBe('ck')
    const [request] = requests
    expect(request?.method).toBe('GET')
    expect(request?.url).toBe('https://api.test/v1/devices/me/envelope')
    expect(request?.headers.get('authorization')).toBe('Bearer signed.jwt')
    expect(request?.headers.get('x-device-id')).toBe('cli-1')
    expect(request?.headers.get('x-device-name')).toBe('Thunderbolt CLI')
    expect(request?.headers.get('x-app-version')).toBe(cliVersion)
  })

  it('posts a JSON body', async () => {
    const { fetchFn, requests } = recording(() => Response.json({ trusted: false }))
    const body = { deviceId: 'cli-1', publicKey: 'pk', mlkemPublicKey: 'mk', name: 'Thunderbolt CLI' }

    await registerDevice(createBackendClient(identity, fetchFn), body)

    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.url).toBe('https://api.test/v1/devices')
    expect(requests[0]?.headers.get('content-type')).toBe('application/json')
    expect(await requests[0]?.json()).toEqual(body)
  })

  it('cancels the pending request with an empty body', async () => {
    const { fetchFn, requests } = recording(() => Response.json({}))

    await cancelPending(createBackendClient(identity, fetchFn))

    expect(requests[0]?.url).toBe('https://api.test/v1/devices/me/cancel-pending')
    expect(await requests[0]?.json()).toEqual({})
  })

  it('throws the status and code of a failed answer', async () => {
    const { fetchFn } = recording(() => Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 }))

    const failure = fetchMyEnvelope(createBackendClient(identity, fetchFn))

    await expect(failure).rejects.toBeInstanceOf(BackendRequestError)
    await expect(failure).rejects.toMatchObject({ status: 403, code: 'DEVICE_DISCONNECTED' })
  })

  it('reports a failed answer without a JSON body by status alone', async () => {
    const { fetchFn } = recording(() => new Response('<html>bad gateway</html>', { status: 502 }))

    await expect(fetchMyEnvelope(createBackendClient(identity, fetchFn))).rejects.toMatchObject({
      status: 502,
      code: null,
    })
  })

  it('reports a connection lost mid-body as a network error', async () => {
    const broken = new ReadableStream({ pull: (controller) => controller.error(new TypeError('reset')) })
    const { fetchFn } = recording(() => new Response(broken))

    await expect(fetchMyEnvelope(createBackendClient(identity, fetchFn))).rejects.toBeInstanceOf(BackendNetworkError)
  })

  it('passes its signal to every request', async () => {
    const controller = new AbortController()
    const signals: (AbortSignal | null | undefined)[] = []
    const fetchFn: AccountFetch = async (_input, init) => {
      signals.push(init?.signal)
      return Response.json({})
    }

    await cancelPending(createBackendClient(identity, fetchFn, controller.signal))
    expect(signals[0]?.aborted).toBe(false)
    controller.abort()

    expect(signals[0]?.aborted).toBe(true)
  })

  it('gives up on a request that never answers, as a network error', async () => {
    const fetchFn: AccountFetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))

    await expect(fetchMyEnvelope(createBackendClient(identity, fetchFn, undefined, 20))).rejects.toBeInstanceOf(
      BackendNetworkError,
    )
  })

  it('stops on the app-version gate', async () => {
    const { fetchFn } = recording(() => appVersionGateResponse('9.0.0'))

    await expect(fetchMyEnvelope(createBackendClient(identity, fetchFn))).rejects.toBeInstanceOf(
      AppVersionUnsupportedError,
    )
  })
})

describe('getSessionUserId', () => {
  it('reads the user id from the session check', async () => {
    const { fetchFn, requests } = recording(() => Response.json({ user: { id: 'user-1' } }))

    expect(await getSessionUserId(createBackendClient(identity, fetchFn))).toBe('user-1')
    expect(requests[0]?.url).toBe('https://api.test/v1/api/auth/get-session')
  })

  it('fails when the session has no user', async () => {
    const { fetchFn } = recording(() => Response.json(null))

    await expect(getSessionUserId(createBackendClient(identity, fetchFn))).rejects.toThrow('no user')
  })
})
