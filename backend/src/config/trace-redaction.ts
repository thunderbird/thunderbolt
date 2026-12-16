/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReadableSpan, SpanProcessor, TimedEvent } from '@opentelemetry/sdk-trace-node'
import { passthroughPrefix } from '@shared/proxy-protocol'

/*
 * What a span may not carry out of the process. `@elysiajs/opentelemetry` copies every parsed
 * request body into `http.request.body`, every response into `http.response.body`, the cookies into
 * `http.request.cookie`, the URL into `url.full`, `url.path` and `url.query`, every request and response header into `http.request.header.<name>` and
 * `http.response.header.<name>`, and an error's message into the span status and its exception
 * event. Bodies and credential headers carry secrets (org keys, OAuth tokens, SSO client secrets,
 * sign-in codes), and an error message can quote a failed query's parameters, a key among them.
 */

// The URL attributes carry invitation tokens in the path and OAuth `code` and `state` in the query.
// `http.route` keeps the route's shape.
const redactedAttributes = new Set([
  'http.request.body',
  'http.response.body',
  'http.request.cookie',
  'url.full',
  'url.path',
  'url.query',
])

/** Headers that carry a credential. `sec-websocket-protocol` carries the WebSocket proxy's session bearer. */
const credentialHeaders = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'set-auth-token',
  'sec-websocket-protocol',
])

/**
 * The proxied headers that are kept. Any other `x-proxy-passthrough-*` header is dropped: a caller
 * forwards provider keys under names no list could anticipate (Brave's `x-subscription-token`).
 */
const harmlessPassthroughHeaders = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-encoding',
  'content-length',
  'content-type',
  'date',
  'user-agent',
  'anthropic-version',
  'anthropic-beta',
  'openai-beta',
  'mcp-protocol-version',
])

const headerAttribute = /^http\.(?:request|response)\.header\.(.+)$/

/** Whether an attribute may not be exported. Header names are matched case-insensitively. */
const isRedacted = (key: string) => {
  if (redactedAttributes.has(key)) {
    return true
  }
  const header = headerAttribute.exec(key.toLowerCase())?.[1]
  if (header === undefined) {
    return false
  }
  if (header.startsWith(passthroughPrefix)) {
    return !harmlessPassthroughHeaders.has(header.slice(passthroughPrefix.length))
  }
  return credentialHeaders.has(header)
}

/** An exception event keeps only the error's type: its message and stack can quote secrets. */
const redactEvent = (event: TimedEvent): TimedEvent =>
  event.name === 'exception'
    ? { ...event, attributes: { 'exception.type': event.attributes?.['exception.type'] ?? 'Error' } }
    : event

/**
 * A copy of `span` without the attributes above, its status message or its exceptions' text. Relies
 * on the SDK span keeping its state in its own fields (sdk-trace-base 2.x), which the copy carries.
 */
const redact = (span: ReadableSpan): ReadableSpan => {
  const attributes = Object.fromEntries(Object.entries(span.attributes).filter(([key]) => !isRedacted(key)))
  const status = { code: span.status.code }
  return Object.assign(Object.create(Object.getPrototypeOf(span)), span, {
    attributes,
    status,
    events: span.events.map(redactEvent),
  })
}

/** `processor`, handed every ended span without the secrets a span can pick up. */
export const withoutSecrets = (processor: SpanProcessor): SpanProcessor => ({
  onStart: (span, context) => processor.onStart(span, context),
  onEnd: (span) => processor.onEnd(redact(span)),
  forceFlush: () => processor.forceFlush(),
  shutdown: () => processor.shutdown(),
})
