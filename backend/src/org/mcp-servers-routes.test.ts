/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/schema'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import type { OrgMcpServer } from '@shared/org-connections'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

const token = 'sk-test-mcp-routes-012345'

describe('/v1/admin/org-mcp-servers', () => {
  let harness: TestAppHandle
  let userId: string
  let consoleSpies: ConsoleSpies

  beforeEach(async () => {
    const fetchFn = (async () => new Response(`denied ${token}`, { status: 401 })) as unknown as typeof fetch
    harness = await createAdminTestApp({ fetchFn })
    const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
    userId = row.id
    consoleSpies = setupConsoleSpy()
  })

  afterEach(async () => {
    const logged = [consoleSpies.log, consoleSpies.info, consoleSpies.warn, consoleSpies.error]
      .flatMap((spy) => spy.mock.calls.flat())
      .map((value) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value))))
      .join(' ')
    consoleSpies.restore()
    await harness.cleanup()
    expect(logged).not.toContain(token)
  })

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path = '',
    body?: unknown,
    headers: Record<string, string> = authHeaders(harness.bearerToken),
  ) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/org-mcp-servers${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )

  const server = { name: 'Docs', type: 'http', url: 'https://mcp.example.com/mcp', token }

  it('needs a session, then the admin role', async () => {
    expect((await call('GET', '', undefined, {})).status).toBe(401)
    const response = await call('POST', '', server)
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
  })

  it('creates, lists, edits and removes a server, never answering with its key', async () => {
    await makeAdmin()
    const created = await call('POST', '', server)
    expect(created.status).toBe(200)
    const saved = (await created.json()) as OrgMcpServer
    expect(saved.credential).toEqual({ set: true, last4: '2345' })

    const listText = await (await call('GET')).text()
    expect(JSON.parse(listText).items).toMatchObject([{ id: saved.id, name: 'Docs' }])
    for (const text of [listText, JSON.stringify(saved)]) {
      expect(text).not.toContain(token)
      expect(text).not.toContain('"value"')
      expect(text).not.toContain('"token"')
    }

    expect(await (await call('PATCH', `/${saved.id}`, { enabled: false })).json()).toMatchObject({ enabled: false })
    expect((await call('DELETE', `/${saved.id}`)).status).toBe(204)
    const gone = await call('PATCH', `/${saved.id}`, { name: 'Back' })
    expect(gone.status).toBe(404)
    expect(await gone.json()).toMatchObject({ code: 'ORG_MCP_SERVER_NOT_FOUND' })
  })

  it('answers a body that fails validation, or does not parse, with a bare 422 that never echoes the key', async () => {
    await makeAdmin()
    for (const body of [
      { ...server, type: 'websocket' },
      { ...server, name: 7 },
      `{"name": "Docs", "type": "http", "url": "https://mcp.example.com/mcp", "token": ${token}}`,
    ]) {
      const response = await call('POST', '', body)
      expect(response.status).toBe(422)
      const text = await response.text()
      expect(JSON.parse(text)).toEqual({ code: 'ORG_INVALID_REQUEST' })
      expect(text).not.toContain(token)
    }
  })

  it('refuses a short key or one with a space with ORG_SECRET_INVALID, without echoing it', async () => {
    await makeAdmin()
    for (const bad of ['sk-test', 'sk-test with-space']) {
      const response = await call('POST', '', { ...server, token: bad })
      expect(response.status).toBe(422)
      const text = await response.text()
      expect(JSON.parse(text)).toMatchObject({ code: 'ORG_SECRET_INVALID' })
      expect(text).not.toContain(bad)
    }
  })

  it('tests a draft and answers a refused key as unauthorized, with no upstream text', async () => {
    await makeAdmin()
    const response = await call('POST', '/test', { type: 'http', url: server.url, token })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ ok: false, reason: 'unauthorized' })
    expect(text).not.toContain(token)
  })
})
