/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The guest side of the bridge.
 *
 * This file had no tests at all, and the host-side suite cannot stand in for
 * it: it exercises Thunderbolt's half of the conversation, so guest origin
 * filtering, request/reply disambiguation and disconnect settlement were
 * covered by nothing. Two of them were broken.
 *
 * `window.parent` is the host here. `connect` refuses to run when
 * `window.parent === window`, so each test installs a fake parent that records
 * what the guest posted and can post back.
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { connect, protocolMarker, readTokenClaims, toolChangeCoalesceMs, type Connection } from './bridge'
import { installWebMcp, resetWebMcpForTests, type ToolManagerTool } from './webmcp'

const hostOrigin = 'https://host.example'

type Posted = { id?: number; method?: string; params?: unknown; result?: unknown }

let posted: Posted[] = []
let realParent: Window
/*
 * Every connection made by a test, torn down after it.
 *
 * `connect` installs a `message` listener, and a test that left one attached
 * meant the *next* test's host message was answered by two bridges. That is not
 * hypothetical: it made a context request look like it returned null, because
 * `posted.find` picked the older connection's reply — one made by an app with no
 * `getContext` — over the one under test.
 */
const openConnections: Connection[] = []

/** Connect, and register the result for teardown. */
const track = async (pending: Promise<Connection>): Promise<Connection> => {
  const connection = await pending
  openConnections.push(connection)
  return connection
}

/**
 * Deliver a message as though the host had sent it.
 *
 * `source` is forced after construction: `MessageEvent`'s initialiser only
 * accepts a real `Window`, and the fake parent below is a plain object, so
 * passing it through the constructor silently leaves `source` null and every
 * message fails the bridge's `event.source !== window.parent` guard.
 *
 * `protocol` is added here rather than by each caller because the bridge drops
 * anything without it, and a test that forgot it would look like a logic bug.
 */
const fromHost = (data: Record<string, unknown>, origin = hostOrigin) => {
  const event = new MessageEvent('message', { data: { protocol: protocolMarker, ...data }, origin })
  Object.defineProperty(event, 'source', { value: window.parent, configurable: true })
  window.dispatchEvent(event)
}

/** The id of the last request the guest posted for `method`. */
const lastRequestId = (method: string): number => {
  const match = [...posted].reverse().find((entry) => entry.method === method)
  if (match?.id === undefined) {
    throw new Error(`no request posted for ${method}; saw ${posted.map((p) => p.method).join(', ')}`)
  }
  return match.id
}

/**
 * Let the microtask queue drain.
 *
 * `tools/list` and `tools/call` are answered asynchronously, because WebMCP's
 * `getTools()` and `executeTool()` are promise-based. So the reply is not in
 * `posted` on the line after the request the way every other handler's is.
 */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  // The registry is module state on the document, so one test's tools would
  // otherwise still be registered in the next.
  resetWebMcpForTests()
  posted = []
  realParent = window.parent
  // A distinct object so `window.parent !== window` and `isEmbedded()` passes.
  const fakeParent = {
    postMessage: (payload: Posted) => {
      posted.push(payload)
    },
  }
  Object.defineProperty(window, 'parent', { value: fakeParent, configurable: true, writable: true })
})

afterEach(() => {
  resetWebMcpForTests()
  for (const connection of openConnections) {
    connection.disconnect()
  }
  openConnections.length = 0
  Object.defineProperty(window, 'parent', { value: realParent, configurable: true, writable: true })
})

/** Connect and answer the handshake, returning the live connection. */
const connected = async (): Promise<Connection> => {
  const pending = connect({ appName: 'Test App', hostOrigin, auth: true })
  fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: { hostContext: { theme: 'dark' } } })
  return track(pending)
}

describe('handshake', () => {
  it('posts initialize to the configured host origin and resolves with its context', async () => {
    const connection = await connected()

    expect(connection.hostContext.theme).toBe('dark')
    expect(posted[0]?.method).toBe('ui/initialize')
  })

  it('rejects rather than hanging when nothing is embedding us', async () => {
    Object.defineProperty(window, 'parent', { value: window, configurable: true, writable: true })

    await expect(connect({ appName: 'Test App', hostOrigin })).rejects.toThrow('not embedded')
  })

  it('rejects when the host refuses the handshake', async () => {
    const pending = connect({ appName: 'Test App', hostOrigin })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: { error: { message: 'unknown app' } } })

    await expect(pending).rejects.toThrow('unknown app')
  })
})

describe('origin filtering', () => {
  it('ignores a reply from any origin but the host', async () => {
    const connection = await connected()
    const inFlight = connection.getAuthToken()
    const id = lastRequestId('ui/request-auth-token')

    // Same id, wrong origin: a page that framed us alongside the host must not
    // be able to answer on Thunderbolt's behalf.
    fromHost(
      { jsonrpc: '2.0', id, result: { token: 'forged', expiresAt: '2099-01-01T00:00:00Z' } },
      'https://evil.test',
    )
    fromHost({ jsonrpc: '2.0', id, result: { token: 'real', expiresAt: '2099-01-01T00:00:00Z' } })

    expect((await inFlight)?.token).toBe('real')
  })
})

describe('request lifecycle', () => {
  it('settles a request the host answers with an error', async () => {
    const connection = await connected()
    const inFlight = connection.getAuthToken()

    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/request-auth-token'), error: { message: 'no session' } })

    expect(await inFlight).toBeNull()
  })

  /*
   * The leak. `disconnect()` removed the listener and left `pending` untouched,
   * so nothing could ever answer an in-flight request and the caller's `await`
   * never returned — an unmounted component's token request hung for the life
   * of the page.
   */
  it('settles in-flight requests on disconnect instead of leaving them pending', async () => {
    const connection = await connected()
    const inFlight = connection.getAuthToken()

    connection.disconnect()

    expect(await inFlight).toBeNull()
  })

  it('ignores a reply that arrives after disconnect', async () => {
    const connection = await connected()
    const inFlight = connection.getAuthToken()
    const id = lastRequestId('ui/request-auth-token')

    connection.disconnect()
    fromHost({ jsonrpc: '2.0', id, result: { token: 'late', expiresAt: '2099-01-01T00:00:00Z' } })

    expect(await inFlight).toBeNull()
  })
})

describe('notifications', () => {
  /*
   * Context is pulled, not pushed. The host asks on every `get_app_context`, so
   * state the user changed a moment ago is in the answer without the app having
   * notified anyone (THU-910).
   */
  it('answers a context request with whatever getContext returns now', async () => {
    let view = 'first'
    const pending = connect({ appName: 'Test App', hostOrigin, getContext: () => ({ title: view, summary: 's' }) })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: {} })
    await track(pending)

    view = 'changed since'
    fromHost({ jsonrpc: '2.0', id: 7, method: 'ui/get-context', params: {} })

    const reply = posted.find((entry) => entry.id === 7)
    expect((reply?.result as { context: { title: string } }).context.title).toBe('changed since')
  })

  it('declares the context capability only when an app supplies getContext', async () => {
    await connected()
    const withoutIt = posted.find((entry) => entry.method === 'ui/initialize')
    expect((withoutIt?.params as { capabilities: { context?: boolean } }).capabilities.context).toBe(false)
  })

  /*
   * A throwing `getContext` must still produce a reply: to the host a throw is
   * indistinguishable from a frame that went away, and silence costs the model
   * the whole deadline.
   */
  it('still answers when getContext throws', async () => {
    const pending = connect({
      appName: 'Test App',
      hostOrigin,
      getContext: () => {
        throw new Error('boom')
      },
    })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: {} })
    await track(pending)

    fromHost({ jsonrpc: '2.0', id: 9, method: 'ui/get-context', params: {} })

    expect((posted.find((entry) => entry.id === 9)?.result as { context: unknown }).context).toBeNull()
    expect(posted.some((entry) => entry.method === 'ui/notifications/error')).toBe(true)
  })

  it('truncates a reported error to the length the host accepts', async () => {
    const connection = await connected()

    connection.reportError('x'.repeat(900))

    const report = posted.find((entry) => entry.method === 'ui/notifications/error')
    expect((report?.params as { message: string }).message).toHaveLength(500)
  })
})

/**
 * Tools reach the host through WebMCP: the app registers on
 * `window.toolManager`, and the bridge reads them back through
 * `document.modelContext`, native or shim (see `webmcp.ts`).
 */
describe('tools', () => {
  /** Register a tool the canonical way, unregistered after the test. */
  const register = (tool: Partial<ToolManagerTool> & Pick<ToolManagerTool, 'name'>, title?: string) =>
    installWebMcp().toolManager.registerTool(
      {
        naturalLanguageProperties: {
          description: `Runs ${tool.name}.`,
          inputSchema: { type: 'object', properties: {} },
          outputSchema: { type: 'string' },
          ...(title ? { title } : {}),
        },
        execute: () => `ran ${tool.name}`,
        ...tool,
      },
      { signal: toolsController.signal },
    )

  let toolsController = new AbortController()

  beforeEach(() => {
    toolsController = new AbortController()
  })

  afterEach(() => {
    toolsController.abort()
  })

  /** Connect and answer the handshake. */
  const connectedApp = async (): Promise<Connection> => {
    const pending = connect({ appName: 'Test App', hostOrigin })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: {} })
    return track(pending)
  }

  const listTools = async (id: number) => {
    fromHost({ jsonrpc: '2.0', id, method: 'tools/list', params: {} })
    await flush()
    return (posted.find((entry) => entry.id === id)?.result as { tools: Array<Record<string, unknown>> }).tools
  }

  const callTool = async (id: number, name: string, args: unknown = {}) => {
    fromHost({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
    await flush()
    return posted.find((entry) => entry.id === id)?.result
  }

  const toolsChangedCount = () => posted.filter((entry) => entry.method === 'ui/notifications/tools-changed').length

  /** Long enough for a coalesced `tools-changed` to go out. */
  const settleAnnouncements = () => new Promise((resolve) => setTimeout(resolve, toolChangeCoalesceMs + 20))

  it('declares the tools capability whether or not anything is registered yet', async () => {
    await connectedApp()

    const handshake = posted.find((entry) => entry.method === 'ui/initialize')
    expect((handshake?.params as { capabilities: { tools: boolean } }).capabilities.tools).toBe(true)
  })

  it('lists registered tools as descriptors only', async () => {
    await register({ name: 'highlight' }, 'Highlight a row')
    await connectedApp()

    expect(await listTools(20)).toEqual([
      {
        name: 'highlight',
        description: 'Runs highlight.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, title: 'Highlight a row' },
      },
    ])
  })

  it('leaves out a tool without natural language properties, as WebMCP does for agents', async () => {
    await installWebMcp().toolManager.registerTool(
      { name: 'internal', execute: () => 'ok' },
      { signal: toolsController.signal },
    )
    await connectedApp()

    expect(await listTools(21)).toEqual([])
    expect(await callTool(22, 'internal')).toEqual({
      content: 'The internal tool is not available to Thunderbolt.',
      isError: true,
    })
  })

  it('runs a tool through executeTool and unwraps a string result', async () => {
    await register({ name: 'highlight', execute: (input: { row?: string }) => `highlighted ${input.row}` })
    await connectedApp()

    expect(await callTool(23, 'highlight', { row: 'row-3' })).toEqual({ content: 'highlighted row-3' })
  })

  it('passes a structured result on as JSON', async () => {
    await register({ name: 'totals', execute: () => ({ revenue: 12, margin: 0.4 }) })
    await connectedApp()

    expect(await callTool(24, 'totals')).toEqual({ content: '{"revenue":12,"margin":0.4}' })
  })

  it('reports an unknown tool as an error result rather than silence', async () => {
    await connectedApp()

    expect(await callTool(25, 'ghost')).toEqual({ content: 'No tool named "ghost" is registered.', isError: true })
  })

  it('reports a throwing tool as failed, without its message, as WebMCP does', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    await register({
      name: 'explode',
      execute: () => {
        throw new Error('internal detail')
      },
    })
    await connectedApp()

    expect(await callTool(26, 'explode')).toEqual({
      content: 'The explode tool threw an error or returned no value.',
      isError: true,
    })
    warn.mockRestore()
  })

  it('says a registered tool the host would reject is unavailable, not unregistered', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    await register({ name: 'orders.list' })
    await connectedApp()

    const result = (await callTool(28, 'orders.list')) as { content: string; isError: boolean }

    expect(result.isError).toBe(true)
    expect(result.content).toContain('not available to Thunderbolt')
    expect(result.content).not.toContain('is registered')
    warn.mockRestore()
  })

  it.each([[null], [[1, 2]], ['text'], [7]])('refuses to run a tool with %p as its arguments', async (args) => {
    let ran = false
    await register({
      name: 'strict',
      execute: () => {
        ran = true
        return 'ok'
      },
    })
    await connectedApp()

    expect(await callTool(29, 'strict', args)).toEqual({
      content: 'The strict tool could not run: arguments must be an object.',
      isError: true,
    })
    expect(ran).toBe(false)
  })

  it('aborts a running tool and posts no reply when disconnected mid-call', async () => {
    let seen: AbortSignal | undefined
    let finish: (value: string) => void = () => {}
    await register({
      name: 'slow',
      execute: (_input: unknown, { signal }: { signal?: AbortSignal }) => {
        seen = signal
        return new Promise<string>((resolve) => {
          finish = resolve
        })
      },
    })
    const connection = await connectedApp()
    fromHost({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'slow', arguments: {} } })
    await flush()
    posted = []

    connection.disconnect()
    finish('late')
    await flush()

    expect(seen?.aborted).toBe(true)
    expect(posted.find((entry) => entry.id === 40)).toBeUndefined()
  })

  it('gives a tool an empty input object when the host sends none', async () => {
    const seen: unknown[] = []
    await register({
      name: 'inspect',
      execute: (input: unknown) => {
        seen.push(input)
        return 'ok'
      },
    })
    await connectedApp()

    await callTool(27, 'inspect', undefined)

    expect(seen).toEqual([{}])
  })

  describe('names the host cannot offer', () => {
    /*
     * WebMCP allows dots and 128 characters; a model provider does not, and the
     * host would drop the tool with a warning in its own console. Filtered and
     * reported here instead, where the app author can see it.
     */
    it('lists the other tools and reports the rejected one once', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {})
      await register({ name: 'highlight' })
      await register({ name: 'orders.list' })
      await connectedApp()

      expect((await listTools(30)).map((tool) => tool.name)).toEqual(['highlight'])
      await listTools(31)

      const reports = posted.filter((entry) => entry.method === 'ui/notifications/error')
      expect(reports).toHaveLength(1)
      expect((reports[0]?.params as { message: string }).message).toContain('orders.list')
      warn.mockRestore()
    })
  })

  describe('tools-changed', () => {
    /*
     * The host lists tools right after the handshake; a tool registered in an
     * effect lands after that. Without the nudge it is in the page and
     * invisible to the model.
     */
    it('tells the host to re-list when a tool is registered after the handshake', async () => {
      await connectedApp()

      await register({ name: 'late' })
      await settleAnnouncements()

      expect(toolsChangedCount()).toBe(1)
    })

    it('tells the host when a tool is unregistered', async () => {
      await register({ name: 'leaving' })
      await connectedApp()
      await settleAnnouncements()
      posted = []

      toolsController.abort()
      await settleAnnouncements()

      expect(toolsChangedCount()).toBe(1)
    })

    it('coalesces a burst of registrations into one notification', async () => {
      await connectedApp()

      for (const name of ['a', 'b', 'c', 'd']) {
        await register({ name })
      }
      await settleAnnouncements()

      expect(toolsChangedCount()).toBe(1)
    })

    it('sends nothing for registrations before the handshake, which the first list covers', async () => {
      await register({ name: 'early' })
      await connectedApp()
      await settleAnnouncements()

      expect(toolsChangedCount()).toBe(0)
    })

    it('drops an announcement still queued when disconnected', async () => {
      const connection = await connectedApp()
      await register({ name: 'queued' })
      connection.disconnect()
      posted = []

      await settleAnnouncements()

      expect(posted).toEqual([])
    })

    it('stops announcing once disconnected', async () => {
      const connection = await connectedApp()
      connection.disconnect()
      posted = []

      await register({ name: 'after_teardown' })
      await settleAnnouncements()

      expect(posted).toEqual([])
    })
  })
})

describe('downloads', () => {
  /** Connect to a host that advertises `downloadFile`, the way Thunderbolt does. */
  const connectedWithDownloads = async (): Promise<Connection> => {
    const pending = connect({ appName: 'Test App', hostOrigin })
    fromHost({
      jsonrpc: '2.0',
      id: lastRequestId('ui/initialize'),
      result: { capabilities: { downloadFile: true } },
    })
    return track(pending)
  }

  const lastDownloadParams = () =>
    [...posted].reverse().find((entry) => entry.method === 'ui/download-file')?.params as {
      contents: { type: string; resource: { uri: string; mimeType?: string; text?: string; blob?: string } }[]
    }

  /** MCP Apps' own request shape, so the same call works against any host that speaks it. */
  it('sends the file as an MCP embedded resource, bytes as base64', async () => {
    const connection = await connectedWithDownloads()
    const saving = connection.downloadFile({
      name: 'Q3 report.pdf',
      contents: new Uint8Array([37, 80, 68, 70]),
      mimeType: 'application/pdf',
    })

    expect(lastDownloadParams()).toEqual({
      contents: [
        {
          type: 'resource',
          resource: { uri: 'file:///Q3%20report.pdf', mimeType: 'application/pdf', blob: 'JVBERg==' },
        },
      ],
    })

    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/download-file'), result: {} })
    await expect(saving).resolves.toBeUndefined()
  })

  it('sends text as text', async () => {
    const connection = await connectedWithDownloads()
    const saving = connection.downloadFile({ name: 'export.csv', contents: 'a,b' })

    expect(lastDownloadParams().contents[0]?.resource).toEqual({ uri: 'file:///export.csv', text: 'a,b' })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/download-file'), result: {} })
    await saving
  })

  /** Encoded in chunks: a whole file spread into one call overflows the stack. */
  it('round-trips a file larger than one encoding chunk', async () => {
    const connection = await connectedWithDownloads()
    const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => index % 251)
    const saving = connection.downloadFile({ name: 'big.pdf', contents: bytes.buffer })

    const blob = lastDownloadParams().contents[0]?.resource.blob ?? ''
    expect(Uint8Array.from(atob(blob), (character) => character.charCodeAt(0))).toEqual(bytes)
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/download-file'), result: {} })
    await saving
  })

  it('rejects with the reason the host gives', async () => {
    const connection = await connectedWithDownloads()
    const saving = connection.downloadFile({ name: 'export.csv', contents: 'a,b' })

    fromHost({
      jsonrpc: '2.0',
      id: lastRequestId('ui/download-file'),
      error: { code: -32002, message: 'Download denied by user' },
    })

    await expect(saving).rejects.toThrow('Download denied by user')
  })

  /** An older Thunderbolt would drop the request and leave the app waiting out a deadline. */
  it('refuses at once, without asking, on a host that cannot save files', async () => {
    const connection = await connected()

    expect(connection.canDownloadFiles).toBe(false)
    await expect(connection.downloadFile({ name: 'export.csv', contents: 'a,b' })).rejects.toThrow('cannot save files')
    expect(posted.some((entry) => entry.method === 'ui/download-file')).toBe(false)
  })
})

/**
 * The guest mints an id for its own document, because the host cannot tell the
 * frame's documents apart: a cross-origin `load` event carries no identity, and
 * the order `initialize` arrives in does not imply which document sent it
 * (THU-908).
 */
describe('document identity', () => {
  it('sends a document id with the handshake', async () => {
    await connected()

    const handshake = posted.find((entry) => entry.method === 'ui/initialize')
    const { documentId } = (handshake?.params as { documentId: string }) ?? {}
    expect(typeof documentId).toBe('string')
    expect(documentId.length).toBeGreaterThan(0)
  })

  it('answers ui/identify with that same id', async () => {
    await connected()
    const handshake = posted.find((entry) => entry.method === 'ui/initialize')

    fromHost({ jsonrpc: '2.0', id: 40, method: 'ui/identify', params: {} })

    expect(posted.find((entry) => entry.id === 40)?.result).toEqual({
      documentId: (handshake?.params as { documentId: string }).documentId,
    })
  })

  /*
   * Answering at all is most of the signal — the host reads silence as "the
   * document that just committed has not introduced itself" — so a second
   * `connect()` in the same document must not invent a new identity, or a
   * reload would look like a navigation.
   */
  it('keeps one id across two connections in the same document', async () => {
    await connected()
    const first = posted.find((entry) => entry.method === 'ui/initialize')
    posted.length = 0

    const pending = connect({ appName: 'Test App', hostOrigin })
    fromHost({ jsonrpc: '2.0', id: lastRequestId('ui/initialize'), result: {} })
    await track(pending)

    const second = posted.find((entry) => entry.method === 'ui/initialize')
    expect((second?.params as { documentId: string }).documentId).toBe(
      (first?.params as { documentId: string }).documentId,
    )
  })
})

describe('readTokenClaims', () => {
  /** base64url over UTF-8, the way a real issuer encodes a payload. */
  const encodePayload = (claims: Record<string, unknown>) => {
    const utf8 = new TextEncoder().encode(JSON.stringify(claims))
    const binary = String.fromCharCode(...utf8)
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }

  /*
   * `atob` yields one char per byte, so a Latin-1 read of a UTF-8 payload
   * mangled any non-ASCII name — and silently, because the mangled bytes are
   * still valid JSON. Exactly the case this function documents itself as being
   * for: putting a name in the corner of the UI.
   */
  it('decodes a non-ASCII name rather than mojibake', () => {
    const token = `header.${encodePayload({ name: 'Jürgen Müller', email: 'jm@example.de' })}.signature`

    expect(readTokenClaims(token)?.name).toBe('Jürgen Müller')
  })

  it('decodes a non-Latin name', () => {
    const token = `header.${encodePayload({ name: '田中太郎', email: 't@example.jp' })}.signature`

    expect(readTokenClaims(token)?.name).toBe('田中太郎')
  })

  it('returns null for a token with no payload segment', () => {
    expect(readTokenClaims('nonsense')).toBeNull()
  })

  it('returns null rather than throwing on a payload that is not JSON', () => {
    expect(readTokenClaims('header.bm90LWpzb24.signature')).toBeNull()
  })
})
