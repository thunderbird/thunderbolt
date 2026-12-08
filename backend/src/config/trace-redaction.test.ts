/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { SpanStatusCode } from '@opentelemetry/api'
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type SpanProcessor,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node'
import { describe, expect, it } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { withoutSecrets } from './trace-redaction'

const key = 'sk-test-trace-redaction-0123'

/*
 * A provider of the test's own, not the global one `@elysiajs/opentelemetry` registers: the global
 * is set once per process, so a suite sharing it can't tell which processor saw a span. The span
 * carries what the plugin writes: the bodies, the cookies, each header, and a failed request's error.
 */
const traced = (processor: SpanProcessor) => {
  const span = new BasicTracerProvider({ spanProcessors: [processor] }).getTracer('test').startSpan('POST /keys')
  span.setAttributes({
    'http.request.method': 'POST',
    'http.route': '/v1/invitations/:token',
    'url.full': `http://localhost/v1/invitations/${key}?code=${key}&state=${key}`,
    'url.path': `/v1/invitations/${key}`,
    'url.query': `code=${key}&state=${key}`,
    'http.request.body': JSON.stringify({ apiKey: key }),
    'http.request.body.size': 40,
    'http.response.body': JSON.stringify({ access_token: key }),
    'http.request.cookie': JSON.stringify({ session: key }),
    'http.request.header.content-type': 'application/json',
    'http.request.header.authorization': `Bearer ${key}`,
    'http.request.header.Authorization': `Bearer ${key}`,
    'http.request.header.cookie': `session=${key}`,
    'http.request.header.x-api-key': key,
    'http.request.header.proxy-authorization': `Basic ${key}`,
    'http.request.header.sec-websocket-protocol': `thunderbolt.v1, thunderbolt.bearer.${key}`,
    'http.request.header.x-proxy-passthrough-authorization': `Bearer ${key}`,
    'http.request.header.x-proxy-passthrough-x-subscription-token': key,
    'http.request.header.X-Proxy-Passthrough-X-Goog-Api-Key': key,
    'http.request.header.x-proxy-passthrough-accept': 'application/json',
    'http.response.header.set-cookie': `session=${key}`,
    'http.response.header.set-auth-token': key,
    'http.response.header.x-proxy-passthrough-set-cookie': `upstream=${key}`,
    'http.response.header.x-proxy-passthrough-content-type': 'application/json',
    'http.response.header.content-type': 'application/json',
  })
  // A failed key write, as Drizzle reports it: the message quotes the query's parameters.
  const error = new DrizzleQueryError('insert into "org_secret" values ($1)', [key], new Error('connection lost'))
  span.recordException(error)
  span.setStatus({ code: SpanStatusCode.ERROR, message: error.message })
  span.end()
}

describe('withoutSecrets', () => {
  it('exports a span without its bodies, cookies, URL, credential headers or error text', () => {
    const exporter = new InMemorySpanExporter()
    traced(withoutSecrets(new SimpleSpanProcessor(exporter)))
    const [span] = exporter.getFinishedSpans()
    expect(span.attributes).toEqual({
      'http.request.method': 'POST',
      'http.route': '/v1/invitations/:token',
      'http.request.body.size': 40,
      'http.request.header.content-type': 'application/json',
      'http.request.header.x-proxy-passthrough-accept': 'application/json',
      'http.response.header.x-proxy-passthrough-content-type': 'application/json',
      'http.response.header.content-type': 'application/json',
    })
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR })
    expect(span.events.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
      { name: 'exception', attributes: { 'exception.type': expect.any(String) } },
    ])
    expect(JSON.stringify(span)).not.toContain(key)
  })

  it('would export the key without it, in attributes, status and exception alike', () => {
    const exporter = new InMemorySpanExporter()
    traced(new SimpleSpanProcessor(exporter))
    const [span] = exporter.getFinishedSpans()
    expect(JSON.stringify(span.attributes)).toContain(key)
    expect(span.status.message).toContain(key)
    expect(JSON.stringify(span.events)).toContain(key)
  })
})
