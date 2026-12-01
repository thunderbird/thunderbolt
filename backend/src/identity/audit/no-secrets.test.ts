/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { challengeTokenHeader } from '@/auth/otp-constants'
import { auditEvent, user } from '@/db/schema'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { createScimClient, entraUser, uniqueSuffix } from '@/test-utils/scim'
import { createTestChallenge } from '@/test-utils/otp-challenge'
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { SendInvitationEmailParams } from '../invitations/email'
import { createInvitation } from '../invitations/invitations'
import {
  createOrgProviderConnection,
  deleteOrgProviderConnection,
  listOrgProviderConnections,
  updateOrgProviderConnection,
} from '@/org/connections'
import { createOrgMcpServer, deleteOrgMcpServer, updateOrgMcpServer } from '@/org/mcp-servers'
import { createOrgModels, deleteOrgModel, updateOrgModel } from '@/org/models'
import { setCatalogModelEnabled } from '@/org/catalog-models'
import { importDeploymentProviders } from '@/org/deployment-import'
import { createTestSettings } from '@/test-utils/settings'
import { defaultModelOpus55 } from '@shared/defaults/models'
import { createScimConnection, retireScimConnection, rotateScimCredential } from '../scim/connections'

/**
 * Runs every audited flow that handles a secret, with the secret known, and checks that no audit
 * row holds it: events keep ids, never the code, token or key itself.
 */
describe('audit events hold no secrets', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    harness = await createTestApp()
  })

  afterEach(async () => {
    await harness.cleanup()
  })

  const auth = (path: string, init: RequestInit = {}) =>
    harness.app.handle(new Request(`http://localhost/v1/api/auth${path}`, init))

  it('keeps no code, session token, API key, invitation token or SCIM token', async () => {
    const secrets: string[] = []
    const [{ id: userId }] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))

    // An email-code sign-in, a wrong code, then a sign-out.
    const sendSignInEmail = mock((_: { otp: string }) => Promise.resolve())
    await createAuth(harness.db, { sendSignInEmail }).api.sendVerificationOTP({
      body: { email: harness.email, type: 'sign-in' },
    })
    const otp = sendSignInEmail.mock.calls[0][0].otp
    const signIn = (code: string) =>
      createTestChallenge(harness.db, harness.email).then((challenge) =>
        auth('/sign-in/email-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [challengeTokenHeader]: challenge },
          body: JSON.stringify({ email: harness.email, otp: code }),
        }),
      )
    const wrongCode = otp === '999999' ? '999998' : '999999'
    await signIn(wrongCode)
    const signedIn = await signIn(otp)
    const bearer = signedIn.headers.get('set-auth-token')!
    secrets.push(otp, wrongCode, bearer, bearer.split('.')[0], harness.bearerToken, harness.bearerToken.split('.')[0])
    await auth('/sign-out', { method: 'POST', headers: authHeaders(bearer) })

    // An API key refused on an admin route.
    const created = await auth('/api-key/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(harness.bearerToken) },
      body: JSON.stringify({}),
    })
    const { key } = (await created.json()) as { key: string }
    secrets.push(key)
    await harness.app.handle(new Request('http://localhost/v1/admin/audit-events', { headers: { 'x-api-key': key } }))

    // An invitation, whose link carries its token.
    const sent: SendInvitationEmailParams[] = []
    await createInvitation(
      harness.db,
      { email: `invitee-${uniqueSuffix()}@example.com`, invitedBy: userId, locale: 'en' },
      async (params) => {
        sent.push(params)
      },
    )
    secrets.push(sent[0].inviteUrl.split('/invite/')[1])

    // A SCIM connection: create, provision, rotate, retire.
    const betterAuth = createAuth(harness.db)
    const scim = await createScimConnection(betterAuth, { actorId: userId, name: `IdP ${uniqueSuffix()}` })
    const rotated = await rotateScimCredential(betterAuth, {
      identityConnectionId: scim.connection.id,
      actorId: userId,
    })
    secrets.push(scim.token, rotated.token)
    await createScimClient((request) => harness.app.handle(request), scim.token).call('POST', '/Users', {
      body: entraUser(`ada-${uniqueSuffix()}@example.com`, `oid-${uniqueSuffix()}`),
    })
    await retireScimConnection(betterAuth, { identityConnectionId: scim.connection.id, actorId: userId })

    const rows = await harness.db.select().from(auditEvent)
    // Each flow must have written its event, or a write that stopped would pass the scan unseen.
    const recorded = (action: string, outcome: string) =>
      rows.filter((row) => row.action === action && row.outcome === outcome).length
    expect(recorded('auth.sign_in', 'failure')).toBeGreaterThanOrEqual(1)
    expect(recorded('auth.sign_in', 'success')).toBeGreaterThanOrEqual(1)
    expect(recorded('auth.sign_out', 'success')).toBe(1)
    expect(recorded('admin.access_denied', 'denied')).toBe(1)
    expect(recorded('invitation.created', 'success')).toBe(1)
    expect(recorded('scim_credential.rotated', 'success')).toBe(1)
    // Ids and times are generated, so only the fields an event's writer fills are checked.
    const written = rows.map(({ id: _id, occurredAt: _at, requestId: _request, ...row }) => JSON.stringify(row))
    for (const secret of secrets) {
      expect(written.filter((row) => row.includes(secret))).toEqual([])
    }
  })

  it('keeps no org key, nor its last 4', async () => {
    const [{ id: actorId }] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    const deps = { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] }
    const keys = ['sk-test-org-first-key-AB12', 'sk-test-org-second-key-CD34', 'sk-test-org-mcp-token-EF56']
    const connection = await createOrgProviderConnection(
      harness.db,
      { provider: 'custom', name: 'Org models', url: 'https://models.example.com/v1', apiKey: keys[0], actorId },
      deps,
    )
    await updateOrgProviderConnection(harness.db, { id: connection.id, apiKey: keys[1], actorId }, deps)
    await updateOrgProviderConnection(
      harness.db,
      { id: connection.id, url: 'https://elsewhere.example.com/v1', actorId },
      deps,
    ).catch(() => undefined)
    await deleteOrgProviderConnection(harness.db, { id: connection.id, actorId })
    const server = await createOrgMcpServer(
      harness.db,
      { name: 'Docs', type: 'http', url: 'https://mcp.example.com/mcp', token: keys[2], actorId },
      deps,
    )
    await updateOrgMcpServer(harness.db, { id: server.id, token: null, actorId }, deps)
    await deleteOrgMcpServer(harness.db, { id: server.id, actorId })

    const rows = await harness.db.select().from(auditEvent)
    const recorded = (action: string, outcome: string) =>
      rows.filter((row) => row.action === action && row.outcome === outcome).length
    expect(recorded('org_connection.created', 'success')).toBe(1)
    expect(recorded('org_connection.updated', 'success')).toBe(1)
    expect(recorded('org_connection.updated', 'denied')).toBe(1)
    expect(recorded('org_connection.deleted', 'success')).toBe(1)
    expect(recorded('org_mcp_server.created', 'success')).toBe(1)
    expect(recorded('org_mcp_server.updated', 'success')).toBe(1)
    const written = rows.map((row) => JSON.stringify(row))
    for (const secret of [...keys, 'AB12', 'CD34', 'EF56']) {
      expect(written.filter((row) => row.includes(secret))).toEqual([])
    }
  })
  it('keeps no org key, nor the connection URL, on the model events', async () => {
    const [{ id: actorId }] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    const deps = { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] }
    const secret = 'sk-test-org-model-key-GH78'
    const url = 'https://models.example.com/tenant-path/v1'
    const connection = await createOrgProviderConnection(
      harness.db,
      { provider: 'custom', name: 'Org models', url, apiKey: secret, actorId },
      deps,
    )
    const [model] = await createOrgModels(harness.db, {
      providerConnectionId: connection.id,
      models: [{ model: 'model-a', name: 'Model A' }],
      actorId,
    })
    await updateOrgModel(harness.db, { id: model.id, patch: { name: 'Renamed', enabled: false }, actorId })
    await deleteOrgModel(harness.db, { id: model.id, actorId })

    const rows = await harness.db.select().from(auditEvent)
    const recorded = (action: string) => rows.filter((row) => row.action === action && row.outcome === 'success').length
    expect(recorded('org_model.created')).toBe(1)
    expect(recorded('org_model.updated')).toBe(1)
    expect(recorded('org_model.deleted')).toBe(1)
    const written = rows.filter((row) => row.action.startsWith('org_model.')).map((row) => JSON.stringify(row))
    for (const value of [secret, 'GH78', url, 'tenant-path']) {
      expect(written.filter((row) => row.includes(value))).toEqual([])
    }
  })

  it('keeps no deployment key, nor its last 4, on the import, connection and catalog switch events', async () => {
    const [{ id: actorId }] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    const keys = ['sk-test-deployment-env-key-IJ90', 'sk-test-deployment-rotated-KL12']
    const quiet = { warn: () => {}, error: () => {} }
    await importDeploymentProviders(harness.db, createTestSettings({ anthropicApiKey: keys[0] }), quiet, {})
    const [connection] = await listOrgProviderConnections(harness.db)
    await updateOrgProviderConnection(harness.db, { id: connection.id, apiKey: keys[1], actorId })
    await deleteOrgProviderConnection(harness.db, { id: connection.id, actorId }).catch(() => undefined)
    await setCatalogModelEnabled(harness.db, { slug: defaultModelOpus55.model, enabled: false, actorId })

    const rows = await harness.db.select().from(auditEvent)
    const recorded = (action: string, outcome: string) =>
      rows.filter((row) => row.action === action && row.outcome === outcome).length
    expect(recorded('org_connection.imported', 'success')).toBe(1)
    expect(recorded('org_connection.updated', 'success')).toBe(1)
    expect(recorded('org_connection.deleted', 'denied')).toBe(1)
    expect(recorded('org_model.updated', 'success')).toBe(1)
    const written = rows.map((row) => JSON.stringify(row))
    for (const secret of [...keys, 'IJ90', 'KL12']) {
      expect(written.filter((row) => row.includes(secret))).toEqual([])
    }
  })
})
