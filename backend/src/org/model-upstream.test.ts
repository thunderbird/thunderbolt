/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createFakeOrgModelProvider } from '@/test-utils/fake-org-model-provider'
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import {
  createOrgAnthropicClient,
  createOrgOpenAIClient,
  orgModelHeaders,
  testOrgModelUpstream,
} from './model-upstream'

const key = 'sk-test-org-key-0123456'
const serverSecret = 'sk-server-env-secret-9876'
const dnsLookup = async () => [{ address: '1.2.3.4', family: 4 }]

/** Server environment a misconfigured deploy could carry. None of it may reach an org provider. */
const serverEnv = {
  ANTHROPIC_AUTH_TOKEN: serverSecret,
  ANTHROPIC_API_KEY: serverSecret,
  ANTHROPIC_BASE_URL: 'https://server-env.test',
  ANTHROPIC_LOG: 'debug',
  OPENAI_LOG: 'debug',
  ANTHROPIC_CUSTOM_HEADERS: `Authorization: Bearer ${serverSecret}\nX-Api-Key: ${serverSecret}\nX-Server-Secret: ${serverSecret}`,
  OPENAI_API_KEY: serverSecret,
  OPENAI_ORG_ID: serverSecret,
  OPENAI_PROJECT_ID: serverSecret,
  OPENAI_ADMIN_KEY: serverSecret,
  OPENAI_BASE_URL: 'https://server-env.test',
  OPENAI_CUSTOM_HEADERS: `Authorization: Bearer ${serverSecret}\nX-Api-Key: ${serverSecret}\nX-Server-Secret: ${serverSecret}`,
}

describe('org model upstream calls', () => {
  let provider: ReturnType<typeof createFakeOrgModelProvider>
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    provider = createFakeOrgModelProvider()
    for (const [name, value] of Object.entries(serverEnv)) {
      saved[name] = process.env[name]
      process.env[name] = value
    }
  })

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  const headersSent = () => provider.calls.map((call) => Object.fromEntries(call.headers))

  it('has an environment that does reach a bare SDK client, so the cases below prove the filter', async () => {
    const bare = {
      openai: new OpenAI({ fetch: provider.fetchFn }),
      anthropic: new Anthropic({ fetch: provider.fetchFn }),
    }
    await bare.openai.models.list().catch(() => undefined)
    await bare.anthropic.models.list().catch(() => undefined)
    expect(provider.calls.map((call) => call.host)).toEqual(['server-env.test', 'server-env.test'])
    for (const call of provider.calls) {
      expect(call.headers.get('authorization')).toBe(`Bearer ${serverSecret}`)
      expect(call.headers.get('x-server-secret')).toBe(serverSecret)
    }
  })

  it('sends the org key as the one credential on the OpenAI wire, and nothing from the environment', async () => {
    const result = await testOrgModelUpstream({ wire: 'openai', url: 'https://models.test/v1', key }, 'model-a', {
      fetchFn: provider.fetchFn,
      dnsLookup,
    })
    expect(result).toEqual({ ok: true, toolSupport: 'supported' })
    const [call] = provider.calls
    expect(call).toMatchObject({ host: 'models.test', path: '/v1/chat/completions', redirect: 'manual' })
    expect(call.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(call.headers.get('x-api-key')).toBeNull()
    expect(JSON.stringify(headersSent())).not.toContain(serverSecret)
    expect([...call.headers.keys()].filter((name) => !name.startsWith('x-stainless-')).sort()).toEqual([
      'accept',
      'authorization',
      'content-type',
      'host',
      'user-agent',
    ])
  })

  it('sends the org key as x-api-key on the Anthropic wire, and nothing from the environment', async () => {
    const result = await testOrgModelUpstream(
      { wire: 'anthropic', url: 'https://api.anthropic.test', key },
      'claude-a',
      { fetchFn: provider.fetchFn, dnsLookup },
    )
    expect(result).toEqual({ ok: true, toolSupport: 'supported' })
    const [call] = provider.calls
    expect(call).toMatchObject({ host: 'api.anthropic.test', path: '/v1/messages', redirect: 'manual' })
    expect(call.headers.get('x-api-key')).toBe(key)
    expect(call.headers.get('authorization')).toBeNull()
    expect(call.headers.get('anthropic-version')).not.toBeNull()
    expect(JSON.stringify(headersSent())).not.toContain(serverSecret)
  })

  it('sends no credential at all for a keyless connection, on the loopback path too', async () => {
    const result = await testOrgModelUpstream(
      { wire: 'openai', url: 'http://localhost:9999/v1', key: null },
      'model-a',
      { fetchFn: provider.fetchFn, dnsLookup },
    )
    expect(result).toEqual({ ok: true, toolSupport: 'supported' })
    const [call] = provider.calls
    // Loopback goes straight to the fetch, so `manual` here is the org fetch's own.
    expect(call).toMatchObject({ host: 'localhost:9999', path: '/v1/chat/completions', redirect: 'manual' })
    expect(call.headers.get('authorization')).toBeNull()
    expect(call.headers.get('x-api-key')).toBeNull()
    expect(JSON.stringify(headersSent())).not.toContain(serverSecret)
  })

  it('keeps only each wire’s headers', () => {
    const sdkHeaders = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'sdk',
      'X-Stainless-Lang': 'js',
      'Anthropic-Version': '2023-06-01',
      'Anthropic-Beta': 'b',
      Authorization: 'Bearer sdk',
      'X-Api-Key': 'sdk',
      'OpenAI-Organization': 'org',
      Cookie: 'c=1',
    }
    expect(Object.fromEntries(orgModelHeaders({ wire: 'openai', url: 'u', key }, sdkHeaders))).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'sdk',
      'x-stainless-lang': 'js',
      authorization: `Bearer ${key}`,
    })
    expect(Object.fromEntries(orgModelHeaders({ wire: 'anthropic', url: 'u', key }, sdkHeaders))).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'sdk',
      'x-stainless-lang': 'js',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'b',
      'x-api-key': key,
    })
  })

  it('builds both SDK clients with their logging off, whatever the environment asks', () => {
    const upstream = { wire: 'openai' as const, url: 'https://models.test/v1', key }
    expect(createOrgOpenAIClient(upstream).logLevel).toBe('off')
    expect(createOrgAnthropicClient({ ...upstream, wire: 'anthropic' }).logLevel).toBe('off')
  })

  it.each([
    ['openai', 'malformed'],
    ['anthropic', 'malformed'],
    ['openai', 'thread-malformed'],
  ] as const)('keeps the console silent on a %s %s event that quotes the key', async (wire, kind) => {
    const echoing = createFakeOrgModelProvider(key)
    echoing.state.mode = { kind }
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
      spyOn(console, method).mockImplementation(() => {}),
    )
    try {
      const result = await testOrgModelUpstream({ wire, url: 'https://models.test/v1', key }, 'model-a', {
        fetchFn: echoing.fetchFn,
        dnsLookup,
      })
      expect(result).toEqual({ ok: false, reason: 'upstream_error' })
      const calls = spies.flatMap((spy) => spy.mock.calls)
      expect(JSON.stringify(calls)).not.toContain(key)
      // Only this module's own body-free line.
      expect(calls.map(([message]) => message)).toEqual(['Org upstream call failed'])
    } finally {
      for (const spy of spies) {
        spy.mockRestore()
      }
    }
  })
})
