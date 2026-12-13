/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import type { db as DbType } from '@/db/client'
import { auditEvent, orgMcpServer, orgSecret, user } from '@/db/schema'
import { createTestDb } from '@/test-utils/db'
import { insertTestUsers } from '@/test-utils/identity'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import * as secretsModule from './secrets'
import { OrgSecretNotFoundError } from './secrets'
import { orgResourceDenialAuditBudget } from './audit'
import { createOrgMcpServer, deleteOrgMcpServer, updateOrgMcpServer } from './mcp-servers'
import { createOrgMcpProxyResolver, type ResolveOrgMcp } from './mcp-proxy'

const token = 'sk-test-mcp-proxy-0123'
const storedUrl = 'https://mcp.example.com/mcp/'
const deps = { dnsLookup: async () => [{ address: '1.2.3.4', family: 4 }] }

describe('createOrgMcpProxyResolver', () => {
  let db: typeof DbType
  let cleanup: () => Promise<void>
  let resolve: ResolveOrgMcp
  const member = { id: 'member-1', isAnonymous: false }

  beforeEach(async () => {
    ;({ db, cleanup } = await createTestDb())
    resolve = createOrgMcpProxyResolver(createAuth(db), db)
    await insertTestUsers(db, { id: member.id, name: 'Member', email: 'member@example.com' })
  })

  afterEach(async () => {
    await cleanup()
  })

  const createServer = (keyed = true) =>
    createOrgMcpServer(
      db,
      { name: 'Docs', type: 'http', url: storedUrl, token: keyed ? token : undefined, actorId: member.id },
      deps,
    )

  const denials = () => db.select().from(auditEvent).where(eq(auditEvent.action, 'org_resource.access_denied'))

  it('allows a member to the stored URL with the key, whichever trailing slash the target carries', async () => {
    const { id } = await createServer()
    for (const targetUrl of [storedUrl, 'https://mcp.example.com/mcp']) {
      expect(await resolve({ user: member, serverId: id, targetUrl })).toEqual({
        ok: true,
        url: storedUrl,
        authorization: `Bearer ${token}`,
      })
    }
    expect(await denials()).toEqual([])
  })

  it('allows a keyless server with nothing added', async () => {
    const { id } = await createServer(false)
    expect(await resolve({ user: member, serverId: id, targetUrl: storedUrl })).toEqual({
      ok: true,
      url: storedUrl,
      authorization: null,
    })
  })

  it('never adds a key to an SSE server, even a keyed row written past the service', async () => {
    const { id } = await createServer()
    await db.update(orgMcpServer).set({ type: 'sse' }).where(eq(orgMcpServer.id, id))
    expect(await resolve({ user: member, serverId: id, targetUrl: storedUrl })).toEqual({
      ok: true,
      url: storedUrl,
      authorization: null,
    })
  })

  it('refuses a target that is not the stored URL, without throwing', async () => {
    const { id } = await createServer()
    for (const targetUrl of [
      'https://mcp.example.com/other',
      'https://attacker.example.com/mcp/',
      'https://mcp.example.com/mcp/?session=1',
      'not a url',
    ]) {
      expect(await resolve({ user: member, serverId: id, targetUrl })).toEqual({ ok: false })
    }
    expect((await denials()).map((row) => row.reason)).toEqual(Array(4).fill('SECRET_URL_MISMATCH'))
  })

  it('refuses a disabled, a removed and an unknown server', async () => {
    const disabled = await createServer()
    await updateOrgMcpServer(db, { id: disabled.id, enabled: false, actorId: member.id }, deps)
    const removed = await createServer()
    await deleteOrgMcpServer(db, { id: removed.id, actorId: member.id })
    for (const serverId of [disabled.id, removed.id, 'no-such-server']) {
      expect(await resolve({ user: member, serverId, targetUrl: storedUrl })).toEqual({ ok: false })
    }
    // Rows written in the same millisecond come back in any order.
    const byTarget = (a: { targetId: string | null }, b: { targetId: string | null }) =>
      (a.targetId ?? '').localeCompare(b.targetId ?? '')
    expect((await denials()).map(({ reason, targetId }) => ({ reason, targetId })).sort(byTarget)).toEqual(
      [
        { reason: 'DISABLED', targetId: disabled.id },
        { reason: 'DELETED', targetId: removed.id },
        { reason: 'DELETED', targetId: 'no-such-server' },
      ].sort(byTarget),
    )
  })

  it('refuses a user without access, and an anonymous one without recording them', async () => {
    const { id } = await createServer()
    await db.insert(user).values({ id: 'outsider', name: 'Outsider', email: 'outsider@example.com' })
    expect(await resolve({ user: { id: 'outsider', isAnonymous: false }, serverId: id, targetUrl: storedUrl })).toEqual(
      { ok: false },
    )
    expect(await resolve({ user: { id: 'anon', isAnonymous: true }, serverId: id, targetUrl: storedUrl })).toEqual({
      ok: false,
    })
    expect(await denials()).toMatchObject([{ reason: 'NO_ACCESS', actorId: 'outsider' }])
  })

  it('refuses a server whose key went away, and an id too long to be one, recording only the first', async () => {
    const { id } = await createServer()
    await db.update(orgSecret).set({ boundUrl: 'https://elsewhere.example.com/mcp' })
    expect(await resolve({ user: member, serverId: id, targetUrl: storedUrl })).toEqual({ ok: false })
    expect(await resolve({ user: member, serverId: 'x'.repeat(256), targetUrl: storedUrl })).toEqual({ ok: false })
    expect((await denials()).map((row) => row.reason)).toEqual(['SECRET_URL_MISMATCH'])
  })

  it('refuses a server whose key was cleared while the request was on its way', async () => {
    const { id } = await createServer()
    // The row read still names the key, but a clear commits before the key is read.
    const read = spyOn(secretsModule, 'readOrgSecretForUrl').mockRejectedValueOnce(new OrgSecretNotFoundError())
    try {
      expect(await resolve({ user: member, serverId: id, targetUrl: storedUrl })).toEqual({ ok: false })
    } finally {
      read.mockRestore()
    }
    expect((await denials()).map((row) => row.reason)).toEqual(['SECRET_URL_MISMATCH'])
  })

  it("records a member's refusals within the denial budget", async () => {
    for (let attempt = 0; attempt < orgResourceDenialAuditBudget.max + 3; attempt++) {
      await resolve({ user: member, serverId: `guess-${attempt}`, targetUrl: storedUrl })
    }
    expect(await denials()).toHaveLength(orgResourceDenialAuditBudget.max)
  })
})
