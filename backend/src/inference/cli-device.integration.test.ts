/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { connectionsFrom, seedManagedModels } from '@/test-utils/deployment-connections'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { clearSettingsCache } from '@/config/settings'
import { session as sessionTable, user as userTable } from '@/db/auth-schema'
import { devicesTable, waitlist } from '@/db/schema'
import { inferenceUsage } from '@/db/inference-usage-schema'
import { challengeNoncesTable, encryptionMetadataTable } from '@/db/encryption-schema'
import { countActiveDevices } from '@/dal'
import { exportSigningPublicKey, generateSigningKeypair, signChallenge } from '@/test-utils/e2ee'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'bun:test'
import { getSharedIsolatedTestDb } from '@/test-utils/db'

const authBaseUrl = 'http://localhost/v1/api/auth'

type DeviceCodeResponse = {
  readonly device_code: string
  readonly user_code: string
}

type DeviceGrantRequestBody =
  | { readonly client_id: string }
  | { readonly userCode: string }
  | {
      readonly grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      readonly device_code: string
      readonly client_id: string
    }

/** Build the minimal usage-bearing OpenAI stream required by the direct inference route. */
const successfulCompletion = (): Response =>
  new Response(
    [
      `data: ${JSON.stringify({
        id: 'chatcmpl-cli-device',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'claude-opus-5-5',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'registered CLI' }, finish_reason: null }],
      })}`,
      `data: ${JSON.stringify({
        id: 'chatcmpl-cli-device',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'claude-opus-5-5',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
      })}`,
      'data: [DONE]',
      '',
    ].join('\n\n'),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )

/** Send JSON to one real Better Auth device-grant endpoint. */
const postAuthJson = (
  app: { handle: (request: Request) => Promise<Response> },
  path: string,
  body: DeviceGrantRequestBody,
  headers: Record<string, string> = {},
): Promise<Response> =>
  app.handle(
    new Request(`${authBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  )

/** Complete the real device grant and return its signed session bearer. */
const issueCliBearer = async (harness: TestAppHandle): Promise<string> => {
  const codeResponse = await postAuthJson(harness.app, '/device/code', { client_id: 'thunderbolt-cli' })
  expect(codeResponse.status).toBe(200)
  const code = (await codeResponse.json()) as DeviceCodeResponse

  // The frontend /device page claims the code for the signed-in user before approving it.
  const claim = await harness.app.handle(
    new Request(`${authBaseUrl}/device?user_code=${code.user_code}`, { headers: authHeaders(harness.bearerToken) }),
  )
  expect(claim.status).toBe(200)

  const approval = await postAuthJson(
    harness.app,
    '/device/approve',
    { userCode: code.user_code },
    authHeaders(harness.bearerToken),
  )
  expect(approval.status).toBe(200)

  const tokenResponse = await postAuthJson(harness.app, '/device/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: code.device_code,
    client_id: 'thunderbolt-cli',
  })
  expect(tokenResponse.status).toBe(200)
  const bearer = tokenResponse.headers.get('set-auth-token')
  if (!bearer) {
    throw new Error('device grant did not expose a signed CLI bearer')
  }
  return bearer
}

/** Send one managed direct-inference request with the supplied bearer. */
const requestDirectInference = (
  harness: TestAppHandle,
  bearer: string,
  content: string,
  headers: Record<string, string> = {},
) =>
  harness.app.handle(
    new Request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bearer}`,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({
        model: 'opus-5-5',
        messages: [{ role: 'user', content }],
        stream: true,
      }),
    }),
  )

const deploymentConnections = connectionsFrom({ anthropic: { key: 'cli-device-provider-key' } })

const originalEnvironment = {
  POSTHOG_API_KEY: process.env.POSTHOG_API_KEY,
  CLI_DEVICE_REGISTRATION_ENABLED: process.env.CLI_DEVICE_REGISTRATION_ENABLED,
}

afterEach(() => {
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = value
    }
  }
  clearSettingsCache()
})

describe('CLI device cross-stack acceptance', () => {
  it('rejects pending CLI inference regardless of an untrusted API-key header', async () => {
    process.env.CLI_DEVICE_REGISTRATION_ENABLED = 'true'
    delete process.env.POSTHOG_API_KEY
    clearSettingsCache()

    const providerRequests: Request[] = []
    const harness = await createTestApp({
      deploymentConnections,
      fetchFn: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          providerRequests.push(input instanceof Request ? input.clone() : new Request(input, init))
          return successfulCompletion()
        },
        { preconnect: () => undefined },
      ),
    })

    try {
      const cliBearer = await issueCliBearer(harness)
      const emptyApiKeyHeaders: Record<string, string>[] = [
        { 'x-api-key': '' },
        { 'X-API-Key': '' },
        { 'x-api-key': '   ' },
      ]
      for (const headers of emptyApiKeyHeaders) {
        const response = await requestDirectInference(harness, cliBearer, 'pending request', headers)
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ code: 'CLI_DEVICE_NOT_BOUND' })
        expect(providerRequests).toHaveLength(0)
      }

      for (const [bearer, headers] of [
        [cliBearer, { 'X-API-Key': 'invalid-synthetic-api-key' }],
        ['invalid.synthetic', { 'x-api-key': '' }],
      ] as const) {
        const response = await requestDirectInference(harness, bearer, 'invalid credential', headers)
        expect(response.status).toBe(401)
        expect(await response.json()).toEqual({ code: 'UNAUTHENTICATED' })
        expect(providerRequests).toHaveLength(0)
      }
    } finally {
      await harness.cleanup()
    }
  })

  it('revokes a registered device-grant CLI before a second direct provider request', async () => {
    process.env.CLI_DEVICE_REGISTRATION_ENABLED = 'true'
    delete process.env.POSTHOG_API_KEY
    clearSettingsCache()

    const cliDeviceId = `cli-${crypto.randomUUID()}`
    const attemptedNormalDeviceId = crypto.randomUUID()
    const trustedAppId = crypto.randomUUID()
    const providerRequests: Request[] = []
    let acceptanceUserId: string | null = null
    const { db: isolatedDatabase } = await getSharedIsolatedTestDb()
    const harness = await createTestApp({
      deploymentConnections,
      database: isolatedDatabase,
      fetchFn: Object.assign(
        async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          providerRequests.push(input instanceof Request ? input.clone() : new Request(input, init))
          return successfulCompletion()
        },
        { preconnect: () => undefined },
      ),
    })

    await seedManagedModels(harness.db)
    try {
      const directRequest = (bearer: string) => requestDirectInference(harness, bearer, 'acceptance request')
      const webInference = await directRequest(harness.bearerToken)
      expect(webInference.status).toBe(200)
      expect(await webInference.text()).toContain('registered CLI')
      expect(providerRequests).toHaveLength(1)
      providerRequests.length = 0

      const cliBearer = await issueCliBearer(harness)
      const attemptedRebind = await harness.app.handle(
        new Request('http://localhost/v1/devices', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cliBearer}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            deviceId: attemptedNormalDeviceId,
            publicKey: 'attempted-normal-public-key',
            mlkemPublicKey: 'attempted-normal-mlkem-public-key',
          }),
        }),
      )
      expect(attemptedRebind.status).toBe(409)
      expect(await attemptedRebind.json()).toEqual({ code: 'SESSION_DEVICE_MISMATCH' })
      expect(
        await harness.db.select().from(devicesTable).where(eq(devicesTable.id, attemptedNormalDeviceId)),
      ).toHaveLength(0)

      const unboundRequests = [
        () => directRequest(cliBearer),
        () =>
          harness.app.handle(
            new Request('http://localhost/v1/tinfoil/chat/completions', {
              method: 'POST',
              headers: { Authorization: `Bearer ${cliBearer}` },
              body: 'opaque-bytes',
            }),
          ),
      ]
      for (const request of unboundRequests) {
        const response = await request()
        expect(response.status).toBe(409)
        expect(await response.json()).toEqual({ code: 'CLI_DEVICE_NOT_BOUND' })
      }
      expect(providerRequests).toHaveLength(0)

      const registration = await harness.app.handle(
        new Request('http://localhost/v1/account/devices/cli', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${cliBearer}`,
            'X-Device-ID': cliDeviceId,
            'X-Device-Name': 'Acceptance CLI',
            'X-App-Version': '1.0.0-test',
          },
        }),
      )
      expect(registration.status).toBe(200)
      expect(await registration.json()).toEqual({ deviceId: cliDeviceId, state: 'registered' })

      const [registeredCliDevice] = await harness.db.select().from(devicesTable).where(eq(devicesTable.id, cliDeviceId))
      acceptanceUserId = registeredCliDevice.userId
      expect(await countActiveDevices(harness.db, acceptanceUserId)).toBe(1)

      const firstInference = await directRequest(cliBearer)
      expect(firstInference.status).toBe(200)
      expect(await firstInference.text()).toContain('registered CLI')
      expect(providerRequests).toHaveLength(1)

      const session = await harness.app.handle(
        new Request(`${authBaseUrl}/get-session`, { headers: authHeaders(harness.bearerToken) }),
      )
      const sessionBody = (await session.json()) as { readonly user: { readonly id: string } }
      acceptanceUserId = sessionBody.user.id
      const now = new Date()
      const signingKeypair = await generateSigningKeypair()
      await harness.db.insert(devicesTable).values({
        id: trustedAppId,
        userId: sessionBody.user.id,
        name: 'Trusted Web App',
        deviceType: 'normal',
        trusted: true,
        approvalPending: false,
        createdAt: now,
        lastSeen: now,
      })
      // v2 E2EE account: the caller proves possession with a signed 'revoke'
      // challenge, and the web session must be bound to its device (THU-873).
      await harness.db.insert(encryptionMetadataTable).values({
        userId: sessionBody.user.id,
        canaryIv: 'acceptance-iv',
        canaryCtext: 'acceptance-ciphertext',
        signingPublicKey: await exportSigningPublicKey(signingKeypair),
        kdfSalt: 'acceptance-salt',
        schemeVersion: 2,
        primaryKeyId: '0',
        keyVersion: 1,
        createdAt: now,
      })
      await harness.db
        .update(sessionTable)
        .set({ deviceId: trustedAppId })
        .where(eq(sessionTable.token, harness.bearerToken.split('.')[0]))

      const revokeNonce = crypto.randomUUID()
      await harness.db.insert(challengeNoncesTable).values({
        nonce: revokeNonce,
        userId: sessionBody.user.id,
        operation: 'revoke',
        deviceId: trustedAppId,
        expiresAt: new Date(now.getTime() + 3600_000),
        consumed: false,
        createdAt: now,
      })
      const revokeProof = {
        signature: await signChallenge(signingKeypair.privateKey, revokeNonce, 'revoke', trustedAppId),
        nonce: revokeNonce,
        operation: 'revoke' as const,
        deviceId: trustedAppId,
      }

      const revoke = await harness.app.handle(
        new Request(`http://localhost/v1/account/devices/${cliDeviceId}/revoke`, {
          method: 'POST',
          headers: {
            ...authHeaders(harness.bearerToken),
            'Content-Type': 'application/json',
            'X-Device-ID': trustedAppId,
          },
          body: JSON.stringify({ proof: revokeProof }),
        }),
      )
      expect(revoke.status).toBe(204)

      const revokedRequestHeaders: Record<string, string>[] = [
        {},
        { 'x-api-key': '' },
        { 'X-API-Key': 'invalid-synthetic-api-key' },
      ]
      for (const headers of revokedRequestHeaders) {
        const revokedInference = await requestDirectInference(harness, cliBearer, 'revoked request', headers)
        expect(revokedInference.status).toBe(401)
      }
      expect(providerRequests).toHaveLength(1)
    } finally {
      await harness.cleanup()
      if (acceptanceUserId) {
        await harness.db.delete(inferenceUsage).where(eq(inferenceUsage.userId, acceptanceUserId))
      }
      await harness.db.delete(userTable).where(eq(userTable.email, harness.email))
      await harness.db.delete(waitlist).where(eq(waitlist.email, harness.email))
    }

    if (!acceptanceUserId) {
      throw new Error('acceptance user id was not resolved')
    }
    expect(await harness.db.select().from(inferenceUsage).where(eq(inferenceUsage.userId, acceptanceUserId))).toEqual(
      [],
    )
  })

  it('does not require device registration when the rollout flag is off', async () => {
    process.env.CLI_DEVICE_REGISTRATION_ENABLED = 'false'
    delete process.env.POSTHOG_API_KEY
    clearSettingsCache()

    const harness = await createTestApp({
      deploymentConnections,
      fetchFn: Object.assign(async () => successfulCompletion(), { preconnect: () => undefined }),
    })
    await seedManagedModels(harness.db)
    try {
      const cliBearer = await issueCliBearer(harness)
      const response = await requestDirectInference(harness, cliBearer, 'flag-off request')

      expect(response.status).toBe(200)
      expect(await response.text()).toContain('registered CLI')
    } finally {
      await harness.cleanup()
    }
  })
})
