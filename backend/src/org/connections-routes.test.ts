/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { user } from '@/db/schema'
import { createAdminTestApp } from '@/test-utils/admin-app'
import { type ConsoleSpies, setupConsoleSpy } from '@/test-utils/console-spies'
import { authHeaders, type TestAppHandle } from '@/test-utils/e2e'
import { deploymentDefaultUrls, seedDeploymentConnection } from '@/test-utils/deployment-connections'
import { grantTestAdmin } from '@/test-utils/identity'
import type { OrgProviderConnection } from '@shared/org-connections'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'

const key = 'sk-test-routes-0123456'

describe('/v1/admin/org-connections', () => {
  let harness: TestAppHandle
  let userId: string
  let consoleSpies: ConsoleSpies
  const upstreamCalls: { url: string; authorization: string | null }[] = []

  beforeEach(async () => {
    upstreamCalls.length = 0
    const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      upstreamCalls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') })
      return new Response(`invalid key ${key}`, { status: 401 })
    }) as typeof fetch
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
    expect(logged).not.toContain(key)
  })

  const makeAdmin = () => grantTestAdmin(harness.db, userId)

  const call = (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path = '',
    body?: unknown,
    headers: Record<string, string> = authHeaders(harness.bearerToken),
  ) =>
    harness.app.handle(
      new Request(`http://localhost/v1/admin/org-connections${path}`, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )

  it('needs a session, then the admin role', async () => {
    expect((await call('GET', '', undefined, {})).status).toBe(401)
    const response = await call('POST', '', { provider: 'openai', name: 'O', apiKey: key })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'ADMIN_REQUIRED' })
  })

  it('creates, lists, edits and removes a connection, never answering with its key', async () => {
    await makeAdmin()
    const created = await call('POST', '', { provider: 'openai', name: 'OpenAI', apiKey: key })
    expect(created.status).toBe(200)
    const connection = (await created.json()) as OrgProviderConnection
    expect(connection.credential).toEqual({ set: true, last4: '3456' })

    const listText = await (await call('GET')).text()
    expect(JSON.parse(listText).items).toMatchObject([{ id: connection.id, name: 'OpenAI' }])
    for (const text of [listText, JSON.stringify(connection)]) {
      expect(text).not.toContain(key)
      expect(text).not.toContain('"value"')
      expect(text).not.toContain('"apiKey"')
    }

    const toggled = await call('PATCH', `/${connection.id}`, { enabled: false })
    expect(await toggled.json()).toMatchObject({ enabled: false })

    expect((await call('DELETE', `/${connection.id}`)).status).toBe(204)
    expect((await (await call('GET')).json()).items).toEqual([])
    const gone = await call('PATCH', `/${connection.id}`, { name: 'Back' })
    expect(gone.status).toBe(404)
    expect(await gone.json()).toMatchObject({ code: 'ORG_CONNECTION_NOT_FOUND' })
  })

  it('removes and adds back a deployment connection, listing the removed ones', async () => {
    await makeAdmin()
    const id = await seedDeploymentConnection(harness.db, { provider: 'anthropic', key })
    expect((await call('DELETE', `/${id}`)).status).toBe(204)
    expect((await (await call('GET')).json()).items).toEqual([])
    const removed = await (await call('GET', '/removed')).json()
    expect(removed).toEqual({
      items: [{ id, provider: 'anthropic', name: 'anthropic', url: deploymentDefaultUrls.anthropic }],
    })

    const added = await call('POST', '', {
      provider: 'anthropic',
      name: 'Anthropic',
      url: deploymentDefaultUrls.anthropic,
      apiKey: key,
    })
    expect(added.status).toBe(200)
    expect(await added.json()).toMatchObject({ id, origin: 'deployment', enabled: true, credential: { set: true } })
    expect((await (await call('GET', '/removed')).json()).items).toEqual([])
  })

  it('refuses Tinfoil without a removed row as a 422, and needs the admin role for the removed list', async () => {
    await makeAdmin()
    const response = await call('POST', '', { provider: 'tinfoil', name: 'T', apiKey: key })
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'ORG_INVALID_REQUEST' })
    expect((await call('GET', '/removed', undefined, {})).status).toBe(401)
  })

  it('answers a body that fails validation, or does not parse, with a bare 422 that never echoes the key', async () => {
    await makeAdmin()
    for (const body of [
      { provider: 'openai', name: 5, apiKey: key },
      { provider: 'bogus', name: 'T', apiKey: key },
      `{"provider": "openai", "name": "O", "apiKey": ${key}}`,
    ]) {
      const response = await call('POST', '', body)
      expect(response.status).toBe(422)
      const text = await response.text()
      expect(JSON.parse(text)).toEqual({ code: 'ORG_INVALID_REQUEST' })
      expect(text).not.toContain(key)
    }
    const patched = await call('PATCH', '/any-id', `{"apiKey": ${key}}`)
    expect(patched.status).toBe(422)
    expect(await patched.text()).not.toContain(key)
  })

  it('refuses a short key or one with a space with ORG_SECRET_INVALID, without echoing it', async () => {
    await makeAdmin()
    for (const apiKey of ['sk-test', 'sk-test with-space']) {
      const response = await call('POST', '', { provider: 'openai', name: 'O', apiKey })
      expect(response.status).toBe(422)
      const text = await response.text()
      expect(JSON.parse(text)).toMatchObject({ code: 'ORG_SECRET_INVALID' })
      expect(text).not.toContain(apiKey)
    }
  })

  it('tests a draft and reports a refused key as auth, with no upstream body', async () => {
    await makeAdmin()
    const response = await call('POST', '/test', { provider: 'openai', apiKey: key })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(JSON.parse(text)).toEqual({ ok: false, reason: 'auth' })
    expect(text).not.toContain(key)
    expect(upstreamCalls).toHaveLength(1)
    expect(new URL(upstreamCalls[0].url).pathname).toBe('/v1/models')
    expect(upstreamCalls[0].authorization).toBe(`Bearer ${key}`)
  })
})
