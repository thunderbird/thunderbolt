/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { clearSettingsCache } from '@/config/settings'
import { cliRegistrationPendingDeviceId } from '@/dal/sessions'
import { apikey, session as sessionTable } from '@/db/auth-schema'
import { rateLimits } from '@/db/rate-limit-schema'
import { createApp } from '@/index'
import { auditEvent } from '@/db/schema'
import { createInferenceRoutes } from '@/inference/routes'
import { getSharedIsolatedTestDb } from '@/test-utils/db'
import { seedManagedModels } from '@/test-utils/deployment-connections'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { afterEach, beforeAll, beforeEach, describe, expect, it, mock, setSystemTime } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Elysia } from 'elysia'
import OpenAI from 'openai'

const authBase = 'http://localhost/v1/api/auth'
const clientId = 'thunderbolt-cli'

const postJson = (
  app: Pick<TestAppHandle['app'], 'handle'>,
  path: string,
  body: Record<string, string>,
  headers: Record<string, string> = {},
) =>
  app.handle(
    new Request(`${authBase}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )

const getSession = (app: TestAppHandle['app'], headers: Record<string, string>) =>
  app.handle(new Request(`${authBase}/get-session`, { headers }))

const deviceTokenBody = (deviceCode: string) => ({
  grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  device_code: deviceCode,
  client_id: clientId,
})

type DeviceCodeResponse = {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval: number
}

type ApiKeyResponse = {
  id: string
  key: string
  expiresAt: string | null
}

describe('Device Authorization Grant (RFC 8628)', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createTestApp()
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const requestDeviceCode = async (): Promise<DeviceCodeResponse> => {
    const res = await postJson(harness.app, '/device/code', { client_id: clientId })
    expect(res.status).toBe(200)
    return (await res.json()) as DeviceCodeResponse
  }

  it('issues device + user codes pointing at the frontend /device page with an RFC-8628 polling interval', async () => {
    const body = await requestDeviceCode()

    expect(body.device_code).toBeTruthy()
    expect(body.user_code).toBeTruthy()
    // verificationUri is derived from appUrl (self-hostable, no hardcoded host).
    expect(body.verification_uri).toBe('http://localhost:1420/device')
    expect(body.verification_uri_complete).toBe(`http://localhost:1420/device?user_code=${body.user_code}`)
    expect(body.interval).toBe(5)
    expect(body.expires_in).toBe(1800)
  })

  it('returns authorization_pending while the user has not approved yet', async () => {
    const { device_code: deviceCode } = await requestDeviceCode()

    const pendingRes = await postJson(harness.app, '/device/token', deviceTokenBody(deviceCode))
    expect(pendingRes.status).toBe(400)
    expect(((await pendingRes.json()) as { error: string }).error).toBe('authorization_pending')
  })

  it('audits a granted and a denied device sign-in, but not polling', async () => {
    // Drop the harness's own sign-in, which can share a millisecond with the test's.
    await harness.db.delete(auditEvent)
    const signInEvents = () =>
      harness.db.select().from(auditEvent).where(eq(auditEvent.action, 'auth.sign_in')).orderBy(auditEvent.occurredAt)
    const claim = (userCode: string) =>
      harness.app.handle(
        new Request(`${authBase}/device?user_code=${userCode}`, { headers: authHeaders(harness.bearerToken) }),
      )

    const pending = await requestDeviceCode()
    expect((await postJson(harness.app, '/device/token', deviceTokenBody(pending.device_code))).status).toBe(400)
    expect((await postJson(harness.app, '/device/token', deviceTokenBody(pending.device_code))).status).toBe(400)
    expect(await signInEvents()).toEqual([])

    const granted = await requestDeviceCode()
    await claim(granted.user_code)
    await postJson(harness.app, '/device/approve', { userCode: granted.user_code }, authHeaders(harness.bearerToken))
    expect((await postJson(harness.app, '/device/token', deviceTokenBody(granted.device_code))).status).toBe(200)

    const denied = await requestDeviceCode()
    await claim(denied.user_code)
    await postJson(harness.app, '/device/deny', { userCode: denied.user_code }, authHeaders(harness.bearerToken))
    expect((await postJson(harness.app, '/device/token', deviceTokenBody(denied.device_code))).status).toBe(400)

    expect(await signInEvents()).toMatchObject([
      { outcome: 'success', metadata: { method: 'device_grant' } },
      { outcome: 'failure', reason: 'access_denied', actorId: null, metadata: { method: 'device_grant' } },
    ])
  })

  it('exposes an approved device credential that authenticates protected routes as the approving account', async () => {
    const { device_code: deviceCode, user_code: userCode } = await requestDeviceCode()

    // The frontend /device page claims the code for the signed-in user before approving it.
    const claimRes = await harness.app.handle(
      new Request(`${authBase}/device?user_code=${userCode}`, { headers: authHeaders(harness.bearerToken) }),
    )
    expect(claimRes.status).toBe(200)
    const approveRes = await postJson(harness.app, '/device/approve', { userCode }, authHeaders(harness.bearerToken))
    expect(approveRes.status).toBe(200)

    const tokenRes = await postJson(harness.app, '/device/token', deviceTokenBody(deviceCode))
    expect(tokenRes.status).toBe(200)
    const granted = (await tokenRes.json()) as { access_token: string; token_type: string }
    expect(granted.token_type).toBe('Bearer')
    expect(granted.access_token).toBeTruthy()

    const bearerToken = tokenRes.headers.get('set-auth-token')
    expect(bearerToken).toBeTruthy()
    expect(bearerToken).not.toBe(granted.access_token)
    expect(tokenRes.headers.get('set-cookie')).toBeNull()
    expect(tokenRes.headers.get('access-control-expose-headers')?.toLowerCase()).toContain('set-auth-token')

    const [persistedSession] = await harness.db
      .select({ deviceId: sessionTable.deviceId })
      .from(sessionTable)
      .where(eq(sessionTable.token, granted.access_token))
      .limit(1)
    expect(persistedSession?.deviceId).toBe(cliRegistrationPendingDeviceId)

    const rawTokenRes = await harness.app.handle(
      new Request('http://localhost/v1/devices/allowlist', { headers: authHeaders(granted.access_token) }),
    )
    expect(rawTokenRes.status).toBe(401)

    if (!bearerToken) {
      throw new Error('approved device response did not expose a bearer token')
    }

    const sessionRes = await getSession(harness.app, authHeaders(bearerToken))
    expect(sessionRes.status).toBe(200)
    const session = (await sessionRes.json()) as { user: { email: string } } | null
    expect(session?.user.email).toBe(harness.email)

    const allowlistRes = await harness.app.handle(
      new Request('http://localhost/v1/devices/allowlist', { headers: authHeaders(bearerToken) }),
    )
    expect(allowlistRes.status).toBe(200)
  })

  it('rejects device approval from an unauthenticated caller', async () => {
    const { user_code: userCode } = await requestDeviceCode()
    const res = await postJson(harness.app, '/device/approve', { userCode })
    expect(res.status).toBe(401)
  })
})

describe('Device Authorization Grant: rate limits', () => {
  const rateLimitEnvKeys = [
    'RATE_LIMIT_ENABLED',
    'TRUSTED_PROXY',
    'DEVICE_AUTH_INTERVAL',
    'DEVICE_AUTH_EXPIRES_IN',
  ] as const
  let savedEnv: Partial<Record<string, string>>
  let db: Awaited<ReturnType<typeof getSharedIsolatedTestDb>>['db']

  // RateLimiterDrizzle commits its own transactions, so it needs the isolated database (see auth-anonymous.test.ts).
  beforeAll(async () => {
    db = (await getSharedIsolatedTestDb()).db
  })

  beforeEach(async () => {
    savedEnv = Object.fromEntries(rateLimitEnvKeys.map((key) => [key, process.env[key]]))
    process.env.RATE_LIMIT_ENABLED = 'true'
    process.env.TRUSTED_PROXY = 'cloudflare'
    process.env.DEVICE_AUTH_INTERVAL = '5s'
    process.env.DEVICE_AUTH_EXPIRES_IN = '30m'
    clearSettingsCache()
    await db.delete(rateLimits)
  })

  afterEach(() => {
    setSystemTime()
    for (const key of rateLimitEnvKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    clearSettingsCache()
  })

  // Both limiters on the path used to refuse the 11th poll; the browser then got 429 on approval too.
  it('never limits a CLI polling every 5 s for the whole code lifetime, and leaves the browser its auth budget', async () => {
    const app = await createApp({ database: db })
    const fromCliHost = { 'cf-connecting-ip': '198.51.100.40' }
    const codeRes = await postJson(app, '/device/code', { client_id: clientId }, fromCliHost)
    const { device_code: deviceCode, user_code: userCode } = (await codeRes.json()) as DeviceCodeResponse
    const start = Date.now()

    // 360 polls span the 30-minute code lifetime, so a cap anywhere in either limiter fails the test.
    for (let poll = 0; poll < 360; poll++) {
      setSystemTime(start + poll * 5000)
      const res = await postJson(app, '/device/token', deviceTokenBody(deviceCode), fromCliHost)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('authorization_pending')
    }

    // Same minute as the last twelve polls, yet the approval is the first point spent from 'auth'.
    const approveRes = await postJson(app, '/device/approve', { userCode }, fromCliHost)
    expect(approveRes.status).toBe(401)
    expect(approveRes.headers.get('ratelimit-remaining')).toBe('9')
    // 360 whole-app polls take about 4 s, close to the suite's 5 s default.
  }, 30_000)

  // The device plugin's built-in rule refused the 6th claim per IP for the whole code lifetime.
  it('limits the browser code claim only by the auth tier', async () => {
    const app = await createApp({ database: db })
    const fromCliHost = { 'cf-connecting-ip': '198.51.100.41' }
    const codeRes = await postJson(app, '/device/code', { client_id: clientId }, fromCliHost)
    const { user_code: userCode } = (await codeRes.json()) as DeviceCodeResponse
    const claim = () =>
      app.handle(
        new Request(`${authBase}/device?user_code=${userCode}`, { headers: { 'cf-connecting-ip': '198.51.100.42' } }),
      )

    for (let attempt = 0; attempt < 10; attempt++) {
      expect((await claim()).status).toBe(200)
    }
    expect((await claim()).status).toBe(429)
  })
})

describe('API key authentication', () => {
  let harness: TestAppHandle
  let savedRegistrationFlag: string | undefined

  beforeEach(async () => {
    savedRegistrationFlag = process.env.CLI_DEVICE_REGISTRATION_ENABLED
    process.env.CLI_DEVICE_REGISTRATION_ENABLED = 'true'
    clearSettingsCache()
    harness = await createTestApp()
    await seedManagedModels(harness.db)
  })

  afterEach(async () => {
    await harness.cleanup()
    if (savedRegistrationFlag === undefined) {
      delete process.env.CLI_DEVICE_REGISTRATION_ENABLED
    } else {
      process.env.CLI_DEVICE_REGISTRATION_ENABLED = savedRegistrationFlag
    }
    clearSettingsCache()
  })

  /** Create an API key owned by the harness user through Better Auth's public endpoint. */
  const createApiKey = async (): Promise<ApiKeyResponse> => {
    const res = await postJson(harness.app, '/api-key/create', {}, authHeaders(harness.bearerToken))
    expect(res.status).toBe(200)
    return (await res.json()) as ApiKeyResponse
  }

  /** Assert a rejected API key produces a generic protected-route response. */
  const expectApiKeyRejected = async (key: string): Promise<void> => {
    const res = await harness.app.handle(
      new Request('http://localhost/v1/devices/allowlist', { headers: { 'x-api-key': key } }),
    )
    const body = await res.text()

    expect(res.status).toBe(401)
    expect(body.toLowerCase()).not.toContain('api key')
  }

  it('authenticates as the owning account when the key is sent via x-api-key', async () => {
    const { key } = await createApiKey()
    expect(key).toBeTruthy()

    const sessionRes = await getSession(harness.app, { 'x-api-key': key })
    expect(sessionRes.status).toBe(200)
    const session = (await sessionRes.json()) as { user: { email: string } } | null
    expect(session?.user.email).toBe(harness.email)
  })

  it('expires newly created api keys after the configured default lifetime', async () => {
    const beforeCreation = Date.now()
    const { expiresAt } = await createApiKey()

    expect(expiresAt).not.toBeNull()
    const expectedExpiry = beforeCreation + 90 * 24 * 60 * 60 * 1000
    expect(Math.abs(new Date(expiresAt!).getTime() - expectedExpiry)).toBeLessThan(5_000)
  })

  it('rejects an unknown api key', async () => {
    const res = await getSession(harness.app, { 'x-api-key': 'not-a-real-key' })
    expect(res.status).toBe(403)
    expect(((await res.json()) as { code: string }).code).toBe('INVALID_API_KEY')
  })

  it('returns 401 from protected routes for an unknown api key', async () => {
    await expectApiKeyRejected('not-a-real-key')
  })

  it('returns 200 from protected routes for a valid api key', async () => {
    const { key } = await createApiKey()
    const res = await harness.app.handle(
      new Request('http://localhost/v1/devices/allowlist', { headers: { 'x-api-key': key } }),
    )

    expect(res.status).toBe(200)
  })

  it('accepts a valid api key for direct managed inference', async () => {
    const { key } = await createApiKey()
    const createCompletion = mock(() =>
      Promise.resolve({
        [Symbol.asyncIterator]: async function* () {
          yield { choices: [{ delta: { content: 'direct response' } }] }
        },
      }),
    )
    const client = Object.assign(new OpenAI({ apiKey: 'test' }), {
      chat: { completions: { create: createCompletion } },
    })
    const app = new Elysia().use(
      createInferenceRoutes({
        auth: createAuth(harness.db),
        database: harness.db,
        getClient: () => ({ client, provider: 'anthropic' }),
        isPostHogConfiguredFn: () => false,
      }),
    )

    const response = await app.handle(
      new Request('http://localhost/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': key },
        body: JSON.stringify({
          model: 'opus-5-5',
          messages: [{ role: 'user', content: 'direct request' }],
          stream: true,
        }),
      }),
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toContain('direct response')
    expect(createCompletion).toHaveBeenCalledTimes(1)
  })

  it('requires web login when a valid api key calls the Tinfoil proxy', async () => {
    const { key } = await createApiKey()

    const response = await harness.app.handle(
      new Request('http://localhost/v1/tinfoil/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'x-api-key': key },
        body: 'opaque-bytes',
      }),
    )

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: { code: 'WEB_LOGIN_REQUIRED' } })
  })

  it.each([['Tinfoil proxy', '/v1/tinfoil/chat/completions', 'application/octet-stream', 'opaque-bytes']])(
    'returns 401 when an invalid api key calls the %s',
    async (_name, path, contentType, body) => {
      const response = await harness.app.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { 'Content-Type': contentType, 'x-api-key': 'not-a-real-key' },
          body,
        }),
      )

      expect(response.status).toBe(401)
    },
  )

  it('returns 401 from protected routes for an expired api key', async () => {
    const { id, key } = await createApiKey()
    await harness.db
      .update(apikey)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(apikey.id, id))

    await expectApiKeyRejected(key)
  })

  it('returns 401 from protected routes for a deleted api key', async () => {
    const { id, key } = await createApiKey()
    const deleteRes = await postJson(harness.app, '/api-key/delete', { keyId: id }, authHeaders(harness.bearerToken))
    expect(deleteRes.status).toBe(200)

    await expectApiKeyRejected(key)
  })

  it('does not throttle a key to the plugin default of 10 requests/day', async () => {
    const { key } = await createApiKey()

    // 12 > the plugin's default maxRequests (10) — all must succeed since per-key
    // rate limiting is disabled for headless CI/self-host use.
    for (const _ of Array.from({ length: 12 })) {
      const res = await getSession(harness.app, { 'x-api-key': key })
      expect(res.status).toBe(200)
      const session = (await res.json()) as { user: { email: string } } | null
      expect(session?.user.email).toBe(harness.email)
    }
  })
})
