/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAuth } from '@/auth/auth'
import { withoutSecrets } from '@/config/trace-redaction'
import { getSettings } from '@/config/settings'
import { harnessUserId } from '@/test-utils/admin-app'
import { authHeaders, createTestApp, type TestAppHandle } from '@/test-utils/e2e'
import { grantTestAdmin } from '@/test-utils/identity'
import { opentelemetry } from '@elysiajs/opentelemetry'
import { context, trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Elysia } from 'elysia'
import { createAdminPassRoutes } from './admin-pass-routes'

/**
 * The mint behind the real OpenTelemetry plugin, with the processor `instrumentation.ts` wraps,
 * exporting to memory: what a trace backend would receive.
 */
describe('a traced POST /v1/admin-pass', () => {
  let harness: TestAppHandle

  beforeEach(async () => {
    // The plugin starts its own SDK only while no global tracer provider is set: clear whatever an
    // earlier suite in this process installed, so the spans reach this test's exporter.
    trace.disable()
    context.disable()
    harness = await createTestApp()
    await grantTestAdmin(harness.db, await harnessUserId(harness))
  })

  afterEach(async () => {
    trace.disable()
    context.disable()
    await harness.cleanup()
  })

  it('exports no pass, no authorization header and no cookie', async () => {
    const exporter = new InMemorySpanExporter()
    const processor = new SimpleSpanProcessor(exporter)
    const app = new Elysia({ prefix: '/v1' })
      .use(opentelemetry({ serviceName: 'admin-pass-traces-test', spanProcessors: [withoutSecrets(processor)] }))
      .use(createAdminPassRoutes({ auth: createAuth(harness.db), database: harness.db, settings: getSettings() }))
    const cookie = 'better-auth.session_token=cookie-secret-value'

    const response = await app.handle(
      new Request('http://localhost/v1/admin-pass', {
        method: 'POST',
        headers: { ...authHeaders(harness.bearerToken), cookie },
      }),
    )
    expect(response.status).toBe(200)
    const { pass } = (await response.json()) as { pass: string }
    await processor.forceFlush()

    const spans = exporter.getFinishedSpans()
    expect(spans.length).toBeGreaterThan(0)
    const exported = JSON.stringify(spans.map((span) => ({ attributes: span.attributes, events: span.events })))
    for (const secret of [pass, pass.split('.')[2], harness.bearerToken, 'cookie-secret-value']) {
      expect(exported).not.toContain(secret)
    }
    // The plugin did record the request, so the check above saw real spans.
    expect(exported).toContain('/v1/admin-pass')
  })
})
