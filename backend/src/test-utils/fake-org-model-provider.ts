/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** One call an org model made, as the provider saw it. */
type FakeOrgModelCall = {
  host: string
  path: string
  method: string
  headers: Headers
  body: Record<string, unknown>
  redirect: RequestRedirect | undefined
  signal: AbortSignal | undefined
}

/**
 * How the fake answers: a reply; a status with the provider's own message; a status for requests
 * with tools only; a redirect; a reply that never ends; one that breaks mid-stream; a stream whose
 * first event is not JSON (on either wire, or as an OpenAI `thread.*` event); an error event inside the stream; no answer until the call is aborted; a
 * stream that ends with no content (`empty`); or a 500 whose body never ends.
 */
export type FakeOrgModelMode =
  | { kind: 'reply' }
  | { kind: 'status'; status: number; message?: string }
  | { kind: 'refuse-tools'; status: number }
  | { kind: 'redirect' }
  | { kind: 'hang' }
  | { kind: 'break' }
  | { kind: 'malformed' }
  | { kind: 'thread-malformed' }
  | { kind: 'stream-error' }
  | { kind: 'stall'; onStart: () => void }
  | { kind: 'empty' }
  | { kind: 'endless-error' }

const sse = (lines: string[]) => lines.map((line) => `${line}\n\n`).join('')

/** The model id the fake names in every streamed event, as a provider names its own. */
export const fakeUpstreamModelName = 'fake-upstream-model-name'

const openAiChunk = (delta: object, finish: string | null) =>
  `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: fakeUpstreamModelName, choices: [{ index: 0, delta, finish_reason: finish }] })}`

const anthropicEvent = (data: { type: string } & Record<string, unknown>) =>
  `event: ${data.type}\ndata: ${JSON.stringify(data)}`

const anthropicStart = anthropicEvent({
  type: 'message_start',
  message: {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: fakeUpstreamModelName,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 0 },
  },
})

const anthropicEvents = () =>
  sse([
    anthropicStart,
    anthropicEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    anthropicEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } }),
    anthropicEvent({ type: 'content_block_stop', index: 0 }),
    anthropicEvent({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    anthropicEvent({ type: 'message_stop' }),
  ])

const eventStream = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { headers: { 'content-type': 'text/event-stream' } })

/**
 * A stand-in for an org admin's provider, at any `*.test` host: a model list, OpenAI-compatible
 * completions and Anthropic Messages, each streaming "Hello". The SSRF guard connects to the pinned
 * IP with the original host in `Host`, so calls are matched on that header. `secretToEcho` goes into
 * every error body and broken stream, so a test can prove none of it reaches a reply or a log.
 */
export const createFakeOrgModelProvider = (secretToEcho = '') => {
  const calls: FakeOrgModelCall[] = []
  const state: { mode: FakeOrgModelMode } = { mode: { kind: 'reply' } }
  const fetchFn = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const headers = new Headers(init?.headers)
    const host = headers.get('host') ?? url.host
    const text = typeof init?.body === 'string' ? init.body : ''
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    calls.push({
      host,
      path: url.pathname,
      method: init?.method ?? 'GET',
      headers,
      body,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    })
    const { mode } = state
    if (mode.kind === 'status' || (mode.kind === 'refuse-tools' && body.tools)) {
      const message = mode.kind === 'status' && mode.message ? mode.message : `refused ${secretToEcho}`
      return Response.json({ error: { message } }, { status: mode.status })
    }
    if (mode.kind === 'endless-error') {
      const filler = new TextEncoder().encode(`${secretToEcho} `.repeat(1_000))
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(filler)
          },
        }),
        { status: 500 },
      )
    }
    if (mode.kind === 'redirect') {
      return new Response(null, { status: 302, headers: { location: `https://elsewhere.test${url.pathname}` } })
    }
    if (mode.kind === 'stall') {
      mode.onStart()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    }
    if (url.pathname.endsWith('/models') || url.pathname.endsWith('/models/user')) {
      return Response.json({
        data: [
          { id: 'model-b', display_name: 'Model B' },
          { id: 'model-a', name: 'Model A', architecture: { input_modalities: ['text', 'image'] } },
        ],
      })
    }
    // Each wire's own shape: OpenAI's data lines carry no event name, Anthropic's each carry one.
    if (mode.kind === 'malformed') {
      return eventStream(
        url.pathname.endsWith('/messages')
          ? `event: content_block_delta\ndata: {not json ${secretToEcho}\n\n`
          : `data: {not json ${secretToEcho}\n\n`,
      )
    }
    // An OpenAI-wire event named `thread.*`, which the OpenAI SDK prints with a bare `console.error`.
    if (mode.kind === 'thread-malformed') {
      return eventStream(`event: thread.run.created\ndata: {not json ${secretToEcho}\n\n`)
    }
    const isAnthropic = url.pathname.endsWith('/messages')
    const opening = isAnthropic ? `${anthropicStart}\n\n` : `${openAiChunk({ role: 'assistant' }, null)}\n\n`
    if (mode.kind === 'empty') {
      return eventStream(
        isAnthropic ? sse([anthropicStart, anthropicEvent({ type: 'message_stop' })]) : `${opening}data: [DONE]\n\n`,
      )
    }
    if (mode.kind === 'stream-error') {
      return eventStream(
        isAnthropic
          ? sse([
              anthropicStart,
              anthropicEvent({
                type: 'error',
                error: { type: 'overloaded_error', message: `overloaded ${secretToEcho}` },
              }),
            ])
          : sse([`data: ${JSON.stringify({ error: { message: `overloaded ${secretToEcho}` } })}`]),
      )
    }
    const reply = isAnthropic
      ? anthropicEvents()
      : sse([openAiChunk({ role: 'assistant', content: 'Hello' }, null), openAiChunk({}, 'stop'), 'data: [DONE]'])
    if (mode.kind === 'hang' || mode.kind === 'break') {
      const encoder = new TextEncoder()
      const first = isAnthropic
        ? reply.split('\n\n').slice(0, 3).join('\n\n') + '\n\n'
        : `${openAiChunk({ role: 'assistant', content: 'Hel' }, null)}\n\n`
      return eventStream(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(first))
            if (mode.kind === 'break') {
              controller.error(new Error(`connection reset by ${secretToEcho}`))
            }
            init?.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')))
          },
        }),
      )
    }
    return eventStream(reply)
  }) as typeof fetch
  return { calls, state, fetchFn }
}
