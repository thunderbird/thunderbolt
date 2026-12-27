/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { createFakeGoogle, fakeGoogleClientId, fakeGoogleClientSecret } from './fake-google'

// What the app asks for when the deployment enables Gmail, Calendar and Drive (the QA stack's GOOGLE_MCP_SERVICES).
const scope = [
  'openid',
  'gmail.modify',
  'gmail.compose',
  'gmail.settings.basic',
  'calendar.calendarlist.readonly',
  'calendar.events.freebusy',
  'calendar.events',
  'drive.readonly',
  'drive.file',
]
  .map((name) => (name === 'openid' ? name : `https://www.googleapis.com/auth/${name}`))
  .join(' ')
const verifier = 'a-pkce-verifier-that-is-long-enough-for-the-test'

// `test:qa` runs from this directory, so the root bunfig's happy-dom preload (its own fetch) stays out.
const fake = createFakeGoogle(0)
afterAll(() => fake.stop(true))

type Reply = { status: number; headers: Headers; body: string }
type Call = { method?: string; headers?: Record<string, string>; body?: string }

/** A real HTTP call to the fake that never follows redirects. */
const call = async (path: string, { method = 'GET', headers = {}, body }: Call = {}): Promise<Reply> => {
  const response = await fetch(new URL(path, fake.url), { method, headers, body, redirect: 'manual' })
  return { status: response.status, headers: response.headers, body: await response.text() }
}

const parse = <T>(schema: z.ZodType<T>, reply: Reply) => schema.parse(JSON.parse(reply.body))

const tokensSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  expires_in: z.number(),
  scope: z.string(),
})
const errorSchema = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: z.string() })),
    details: z.array(z.object({ reason: z.string() })).optional(),
  }),
})
const toolResultSchema = z.object({
  result: z.object({
    structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    isError: z.boolean().optional(),
  }),
})
const eventsSchema = z.object({
  events: z.array(z.object({ summary: z.string(), start: z.object({ dateTime: z.string().optional() }) })),
  nextPageToken: z.string().optional(),
})

const callback = 'http://localhost:1424/oauth/callback'

const tokenRequest = (fields: Record<string, string>) =>
  call('/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: fakeGoogleClientId,
      client_secret: fakeGoogleClientSecret,
      ...fields,
    }).toString(),
  })

/** Picks `account` on the chooser and returns the code it redirects back with. */
const authorize = async (account: string) => {
  const params = new URLSearchParams({
    client_id: fakeGoogleClientId,
    redirect_uri: callback,
    response_type: 'code',
    scope,
    state: 's1',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    account,
  })
  const reply = await call(`/o/oauth2/v2/auth?${params}`)
  expect(reply.status).toBe(302)
  const location = new URL(reply.headers.get('location') ?? '')
  expect(location.origin + location.pathname).toBe(callback)
  expect(location.searchParams.get('state')).toBe('s1')
  expect(location.searchParams.get('iss')).toBe(fake.url.origin)
  return location.searchParams.get('code') ?? ''
}

const exchange = async (account: string, overrides: Record<string, string> = {}) =>
  tokenRequest({
    grant_type: 'authorization_code',
    code: await authorize(account),
    redirect_uri: callback,
    code_verifier: verifier,
    ...overrides,
  })

const connect = async (account: string) => parse(tokensSchema, await exchange(account))

const get = (path: string, accessToken: string) => call(path, { headers: { Authorization: `Bearer ${accessToken}` } })

/** One JSON-RPC request to a product's MCP endpoint. */
const rpc = (product: string, accessToken: string, method: string, params: Record<string, unknown> = {}) =>
  call(`/${product}mcp/mcp/v1`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })

/** Calls a tool and returns its structured result, failing the test on a tool error. */
const tool = async <T>(schema: z.ZodType<T>, product: string, accessToken: string, name: string, args = {}) => {
  const { result } = parse(toolResultSchema, await rpc(product, accessToken, 'tools/call', { name, arguments: args }))
  expect(result.isError).toBeUndefined()
  return schema.parse(result.structuredContent)
}

const toolError = async (product: string, accessToken: string, name: string, args = {}) => {
  const { result } = parse(toolResultSchema, await rpc(product, accessToken, 'tools/call', { name, arguments: args }))
  expect(result.isError).toBe(true)
  return result.content[0].text
}

const day = 86_400_000
/** The next Thursday after today, as the calendar tools' offset-free local date. */
const nextThursday = () => {
  const today = Date.now() - (Date.now() % day)
  return new Date(today + ((4 - new Date().getUTCDay() + 7) % 7 || 7) * day).toISOString().slice(0, 10)
}

const events = (accessToken: string, calendarId?: string) =>
  tool(eventsSchema, 'calendar', accessToken, 'list_events', {
    calendarId,
    startTime: `${nextThursday()}T00:00:00`,
    endTime: `${nextThursday()}T23:59:59`,
  })

const times = (items: z.infer<typeof eventsSchema>['events']) =>
  items.filter((item) => item.start.dateTime).map((item) => `${item.start.dateTime?.slice(11, 16)} ${item.summary}`)

describe('fake Google', () => {
  it('lists every account on the chooser', async () => {
    const params = new URLSearchParams({ client_id: fakeGoogleClientId, response_type: 'code', redirect_uri: callback })
    const chooser = await call(`/o/oauth2/v2/auth?${params}`)
    for (const name of 'jonas camille expired revoked no-calendar-api no-calendar-scope empty big'.split(' ')) {
      expect(chooser.body).toContain(`${name}@gmail.test`)
    }
  })

  it('advertises each MCP server and its authorization server the way Google does', async () => {
    const origin = fake.url.origin
    const unauthorized = await rpc('gmail', 'not-a-token', 'initialize')
    expect(unauthorized.status).toBe(401)
    expect(unauthorized.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/gmailmcp/mcp/v1"`,
    )

    const resource = JSON.parse((await call('/.well-known/oauth-protected-resource/calendarmcp/mcp/v1')).body)
    expect(resource).toMatchObject({ resource: `${origin}/calendarmcp/mcp/v1`, authorization_servers: [`${origin}/`] })

    const server = JSON.parse((await call('/.well-known/oauth-authorization-server')).body)
    expect(server).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/o/oauth2/v2/auth`,
      token_endpoint: `${origin}/token`,
    })
    expect((await call('/.well-known/oauth-protected-resource/drivemcp/mcp/v1')).status).toBe(200)
    expect((await call('/.well-known/oauth-protected-resource/docsmcp/mcp/v1')).status).toBe(404)
    expect((await call('/favicon.ico')).status).toBe(404)
  })

  it('speaks MCP: initialize, notifications and tools/list with read-only hints', async () => {
    const { access_token } = await connect('camille@gmail.test')
    const init = JSON.parse((await rpc('gmail', access_token, 'initialize', { protocolVersion: '2025-06-18' })).body)
    expect(init.result.protocolVersion).toBe('2025-06-18')

    const notification = await call('/gmailmcp/mcp/v1', {
      method: 'POST',
      headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    })
    expect(notification.status).toBe(202)

    const listed = z.object({
      result: z.object({
        tools: z.array(z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean() }) })),
      }),
    })
    const tools = parse(listed, await rpc('gmail', access_token, 'tools/list')).result.tools
    expect(tools.map((item) => item.name)).toEqual([
      'search_threads',
      'get_thread',
      'get_message',
      'list_labels',
      'create_draft',
    ])
    expect(tools.find((item) => item.name === 'create_draft')?.annotations.readOnlyHint).toBe(false)
  })

  it("serves both of Jonas's calendars, so only 11:00-12:00 is free in both on Thursday", async () => {
    const { access_token } = await connect('jonas@gmail.test')
    const calendars = await tool(
      z.object({ calendars: z.array(z.object({ id: z.string() })) }),
      'calendar',
      access_token,
      'list_calendars',
    )
    expect(calendars.calendars.map((item) => item.id)).toEqual(['jonas@gmail.test', 'jonas@northwind.test'])

    expect(times((await events(access_token)).events)).toEqual([
      '09:00 Client workshop (Acme)',
      '12:00 Lunch with Ana',
      '13:00 Proposal writing',
      '16:00 Quarterly planning',
    ])
    expect(times((await events(access_token, 'jonas@northwind.test')).events)).toEqual(['15:00 Design review'])

    const slots = z.object({
      timeSlots: z.array(
        z.object({ start: z.object({ dateTime: z.string() }), end: z.object({ dateTime: z.string() }) }),
      ),
      omittedAttendees: z.array(z.string()),
    })
    const suggested = await tool(slots, 'calendar', access_token, 'suggest_time', {
      attendeeEmails: ['primary', 'jonas@northwind.test', 'nobody@example.test'],
      startTime: `${nextThursday()}T00:00:00`,
      endTime: `${nextThursday()}T23:59:59`,
      durationMinutes: 60,
    })
    expect(
      suggested.timeSlots.map((slot) => `${slot.start.dateTime.slice(11, 16)}-${slot.end.dateTime.slice(11, 16)}`),
    ).toEqual(['11:00-12:00'])
    expect(suggested.omittedAttendees).toEqual(['nobody@example.test'])

    expect(await toolError('calendar', access_token, 'list_events', { calendarId: 'nobody@example.test' })).toContain(
      'Not Found',
    )
    expect(await toolError('calendar', access_token, 'list_events', { startTime: 'next Thursday' })).toContain(
      'Invalid argument',
    )
    const user = parse(z.object({ email: z.string() }), await get('/oauth2/v2/userinfo', access_token))
    expect(user.email).toBe('jonas@gmail.test')
  })

  it("finds only Camille's 6 unread emails, reads one and drafts a reply", async () => {
    const { access_token } = await connect('camille@gmail.test')
    const threads = z.object({
      threads: z.array(z.object({ id: z.string(), messages: z.array(z.object({ sender: z.string() })) })),
      resultCountEstimate: z.string(),
    })
    const unread = await tool(threads, 'gmail', access_token, 'search_threads', { query: 'is:unread' })
    expect(unread.resultCountEstimate).toBe('6')
    expect(unread.threads[0].messages[0].sender).toBe('Rita Okafor <rita.okafor@northstar-ventures.test>')

    const message = await tool(
      z.object({ subject: z.string(), plaintextBody: z.string() }),
      'gmail',
      access_token,
      'get_message',
      { messageId: unread.threads[0].id },
    )
    expect(message.subject).toBe('Term sheet: signature needed today by 17:00 UTC')
    expect(message.plaintextBody).toContain('17:00 UTC')

    const none = await tool(threads, 'gmail', access_token, 'search_threads', { query: 'is:unread from:paul outage' })
    expect(none.threads).toEqual([])

    const draft = await tool(
      z.object({ id: z.string(), threadId: z.string(), labelIds: z.array(z.string()) }),
      'gmail',
      access_token,
      'create_draft',
      { replyToMessageId: unread.threads[0].id, body: 'Signed, sending it back before 17:00.' },
    )
    expect(draft.id).toStartWith('r-')
    expect(draft.threadId).toBe(unread.threads[0].id)
    expect(draft.labelIds).toEqual(['DRAFT'])
    expect(await toolError('gmail', access_token, 'get_thread', { threadId: 'missing' })).toContain('not found')
  })

  it('searches, reads and creates Drive files the way the Drive MCP server does', async () => {
    const { access_token } = await connect('jonas@gmail.test')
    const files = z.object({
      files: z.array(
        z.object({ id: z.string(), title: z.string(), mimeType: z.string(), contentSnippet: z.string().optional() }),
      ),
      nextPageToken: z.string().optional(),
    })
    const titles = async (query?: string) =>
      (await tool(files, 'drive', access_token, 'search_files', { query })).files.map((file) => file.title)

    // Newest first, trashed files left out unless the query asks for them.
    expect(await titles()).toEqual([
      'Acme workshop agenda',
      'Northstar term sheet v1 (draft).pdf',
      'Q3 budget',
      'Lisbon conference travel',
      'Team photo.jpg',
      'Projects',
    ])
    expect(await titles("fullText contains 'NDA'")).toEqual(['Acme workshop agenda'])
    expect(await titles("mimeType = 'application/vnd.google-apps.spreadsheet' and title contains 'budget'")).toEqual([
      'Q3 budget',
    ])
    expect(await titles('trashed = true')).toEqual(['Old proposal (2025)'])
    expect(await titles("modifiedTime >= '2000-01-01T00:00:00Z' and starred = true")).toEqual(['Acme workshop agenda'])
    // A value that reads like a trashed term is still just text.
    expect(await titles("fullText contains 'trashed = true'")).toEqual([])
    for (const query of ['name has budget', "title = 'Q3 budget' and", 'starred > true', "fullText = 'NDA'"]) {
      expect(await toolError('drive', access_token, 'search_files', { query })).toContain('Invalid query')
    }

    const contentSchema = z.object({
      title: z.string(),
      fileContent: z.string(),
      textFormattingNotSupported: z.boolean().optional(),
    })
    const budget = await tool(contentSchema, 'drive', access_token, 'read_file_content', {
      fileId: '1Q3Budget00000000000000000000',
    })
    expect(budget.fileContent).toContain('Production database,1200')
    const photo = await tool(contentSchema, 'drive', access_token, 'read_file_content', {
      fileId: '1TeamPhoto0000000000000000000',
    })
    expect(photo).toMatchObject({ fileContent: '', textFormattingNotSupported: true })
    expect(await toolError('drive', access_token, 'get_file_metadata', { fileId: 'missing' })).toContain('not found')

    const created = await tool(
      z.object({ id: z.string(), mimeType: z.string(), viewUrl: z.string() }),
      'drive',
      access_token,
      'create_file',
      { title: 'Workshop notes', contentMimeType: 'text/plain', textContent: 'Acme agreed to the pilot.' },
    )
    expect(created.mimeType).toBe('application/vnd.google-apps.document')
    expect(created.viewUrl).toBe(`https://docs.google.com/document/d/${created.id}/edit`)
    expect(await toolError('drive', access_token, 'create_file', { title: 'x', textContent: 'y' })).toContain(
      'contentMimeType',
    )

    const big = await connect('big@gmail.test')
    const first = await tool(files, 'drive', big.access_token, 'search_files', { pageSize: 500 })
    expect(first.files).toHaveLength(100)
    expect(first.nextPageToken).toBe('100')
    expect(
      (await tool(files, 'drive', (await connect('empty@gmail.test')).access_token, 'search_files')).files,
    ).toEqual([])
  })

  it('fails calendar calls with the reason Google gives, while Gmail keeps working', async () => {
    const disabled = await connect('no-calendar-api@gmail.test')
    const disabledReply = await rpc('calendar', disabled.access_token, 'tools/list')
    expect(disabledReply.status).toBe(403)
    const { error } = parse(errorSchema, disabledReply)
    expect([error.errors[0].reason, error.details?.[0].reason]).toEqual(['accessNotConfigured', 'SERVICE_DISABLED'])
    expect((await rpc('gmail', disabled.access_token, 'tools/list')).status).toBe(200)

    const noScope = await connect('no-calendar-scope@gmail.test')
    expect(noScope.scope).not.toContain('calendar')
    const scopeReply = await rpc('calendar', noScope.access_token, 'tools/list')
    expect(scopeReply.status).toBe(403)
    expect(scopeReply.headers.get('www-authenticate')).toStartWith('Bearer error="insufficient_scope"')
    expect(parse(errorSchema, scopeReply).error.errors[0].reason).toBe('insufficientPermissions')
  })

  it('makes expired@ refresh on every call and revoked@ fail to refresh', async () => {
    const expired = await connect('expired@gmail.test')
    expect(expired.expires_in).toBe(1)
    expect((await tokenRequest({ grant_type: 'refresh_token', refresh_token: expired.refresh_token })).status).toBe(200)

    const revoked = await connect('revoked@gmail.test')
    const refused = await tokenRequest({ grant_type: 'refresh_token', refresh_token: revoked.refresh_token })
    expect(refused.status).toBe(400)
    expect(JSON.parse(refused.body)).toEqual({
      error: 'invalid_grant',
      error_description: 'Token has been expired or revoked.',
    })
  })

  it('checks the client secret and PKCE', async () => {
    expect((await exchange('jonas@gmail.test', { client_secret: 'nope' })).status).toBe(401)
    const wrongVerifier = await exchange('jonas@gmail.test', { code_verifier: 'other' })
    expect(JSON.parse(wrongVerifier.body)).toMatchObject({ error: 'invalid_grant' })
  })

  it('pages big@ and answers CORS preflights', async () => {
    const { access_token } = await connect('big@gmail.test')
    const page = z.object({ threads: z.array(z.unknown()), nextPageToken: z.string().optional() })
    const first = await tool(page, 'gmail', access_token, 'search_threads', { query: 'in:inbox', pageSize: 100 })
    expect(first.threads).toHaveLength(50)
    expect(first.nextPageToken).toBe('50')

    const preflight = await call('/gmailmcp/mcp/v1', {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:1424', 'Access-Control-Request-Headers': 'authorization' },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    expect(preflight.headers.get('access-control-allow-headers')).toBe('authorization')
  })
})
