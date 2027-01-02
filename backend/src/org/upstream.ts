/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getSettings } from '@/config/settings'
import { createMcpFetch } from '@/hosted-agent/mcp-fetch'
import { withDeadline } from '@/utils/deadline'
import { createMCPClient } from '@ai-sdk/mcp'
import { BlockedUrlError, createSafeFetch, type DnsLookup, type PinOptions } from '@/utils/url-validation'
import type { OrgUrlOptions } from './url'
import type {
  OrgConnectionTestFailure,
  OrgConnectionTestResult,
  OrgAdminCreatableProviderType,
  OrgMcpServerTestFailure,
  OrgMcpServerTestResult,
  OrgMcpServerType,
} from '@shared/org-connections'
import { redirectStatuses } from '@shared/proxy-protocol'
import { isLocalDevelopmentUrl } from './url'

/*
 * Calls from the backend to an org resource's upstream with its key. Every one goes through
 * `createOrgUpstreamFetch`, which never follows a redirect, so a key reaches only the URL it was
 * saved for. Nothing here reads an upstream body into a reply or a log.
 */

export type OrgUpstreamDeps = {
  fetchFn?: typeof fetch
  dnsLookup?: DnsLookup
  /** The attested Tinfoil transport "Test model" uses; defaults to a fresh one per call (tests inject a fake). */
  confidentialTransport?: { fetch: typeof fetch; baseURL: string }
}

/** The upstream answered with a redirect, which an org call never follows. */
class OrgUpstreamRedirectError extends Error {
  constructor() {
    super('The org upstream answered with a redirect')
    this.name = 'OrgUpstreamRedirectError'
  }
}

const orgUpstreamTimeoutMs = 15_000

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

/**
 * The fetch every org call that carries a key goes through. A plain-http loopback URL (development
 * and tests only) goes direct; anything else through the SSRF guard. Redirects are never followed:
 * a 3xx is cancelled unread and throws `OrgUpstreamRedirectError`. `pinOptions` loosens the guard for
 * the caller: a model provider's URL may sit on a private network (see `PinOptions`).
 */
export const createOrgUpstreamFetch = (
  { fetchFn = globalThis.fetch, dnsLookup }: OrgUpstreamDeps = {},
  pinOptions: PinOptions = {},
) => {
  const safeFetch = createSafeFetch(fetchFn, dnsLookup, pinOptions)
  const orgFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlOf(input)
    const manual = { ...init, redirect: 'manual' } as const
    const response = isLocalDevelopmentUrl(url) ? await fetchFn(url, manual) : await safeFetch(url, manual)
    if (redirectStatuses.has(response.status)) {
      await response.body?.cancel()
      throw new OrgUpstreamRedirectError()
    }
    return response
  }
  return Object.assign(orgFetch, { preconnect: fetchFn.preconnect }) as typeof fetch
}

/**
 * The URL rules for a model provider connection's URL, saved or typed for a test: how it may be written
 * (`format`) and where it may be dialled (`pin`). A model server on the organization's own network is the main
 * reason to self-host, so the URL's private-network address and plain http are allowed, unless the operator
 * turned that off (`ORG_PRIVATE_MODEL_URLS_ENABLED=false`). MCP servers, agents and Haystack keep the strict rules.
 */
export const orgProviderUrlRules = (): { format: OrgUrlOptions; pin: PinOptions } =>
  getSettings().orgPrivateModelUrlsEnabled
    ? { format: { allowPlainHttp: true }, pin: { allowPrivateNetwork: true } }
    : { format: {}, pin: { requirePublicHttps: true } }

/** Whether an upstream call failed on the SSRF guard or a redirect: the server is not one a key may go to. */
export const isOrgUpstreamBlocked = (error: unknown) =>
  error instanceof BlockedUrlError || error instanceof OrgUpstreamRedirectError

const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` })

/** The Messages API version every org call to Anthropic names. */
export const anthropicApiVersion = '2023-06-01'

/** The headers that carry `key` to each provider's API. */
export const orgProviderCredentialHeaders = {
  openai: bearer,
  anthropic: (key) => ({ 'x-api-key': key, 'anthropic-version': anthropicApiVersion }),
  openrouter: bearer,
  fireworks: bearer,
  custom: bearer,
  haystack: bearer,
} satisfies Record<OrgAdminCreatableProviderType, (key: string) => Record<string, string>>

/**
 * The path of an authenticated, unbilled read per provider, so a bad key fails. OpenRouter's
 * `/models` is public, so it reads `/key`. Fireworks' `/inference/v1/models` answered 401 both to a
 * made-up key and to no key (checked 2026-11-30), so it is a real key check.
 */
const providerCheckPaths = {
  openai: '/models',
  anthropic: '/v1/models',
  openrouter: '/key',
  fireworks: '/models',
  custom: '/models',
  haystack: '/pipelines',
} satisfies Record<OrgAdminCreatableProviderType, string>

/** `path` under a stored base URL, with no doubled slash. */
export const orgUpstreamUrl = (url: string, path: string) => `${url.replace(/\/+$/, '')}${path}`

/**
 * Log a failed upstream call by reason and error class only: an error's message can quote the URL
 * or the upstream's body, and with them the key.
 */
export const logTestFailure = (
  test: 'provider' | 'mcp' | 'model-catalog' | 'model-test',
  reason: string,
  error: unknown,
) =>
  console.warn('Org upstream call failed', {
    test,
    reason,
    errorClass: error instanceof Error ? error.constructor.name : typeof error,
  })

/** The failure an upstream status means, or null for a success. */
export const orgUpstreamStatusFailure = (status: number): OrgConnectionTestFailure | null => {
  if (status < 400) {
    return null
  }
  if (status === 401 || status === 403) {
    return 'auth'
  }
  if (status === 404) {
    return 'not_found'
  }
  return status === 429 ? 'rate_limit' : 'upstream_error'
}

/**
 * Check that a provider answers at `url` and takes `key`. A `custom` server may serve `/models`
 * without a key, so a pass there proves only that it is reachable. The reply is a reason code,
 * never the upstream's body. `pinOptions` is the policy for `url`: the provider rules for a model provider URL,
 * saved or typed for a test.
 */
export const testOrgProviderUpstream = async (
  { provider, url, key }: { provider: OrgAdminCreatableProviderType; url: string; key: string | null },
  deps: OrgUpstreamDeps = {},
  pinOptions: PinOptions = {},
): Promise<OrgConnectionTestResult> => {
  const orgFetch = createOrgUpstreamFetch(deps, pinOptions)
  try {
    const response = await withDeadline(orgUpstreamTimeoutMs, (signal) =>
      orgFetch(orgUpstreamUrl(url, providerCheckPaths[provider]), {
        headers: key ? orgProviderCredentialHeaders[provider](key) : {},
        signal,
      }),
    )
    await response.body?.cancel()
    const reason = orgUpstreamStatusFailure(response.status)
    return reason ? { ok: false, reason } : { ok: true }
  } catch (error) {
    const reason = isOrgUpstreamBlocked(error) ? 'blocked' : 'connection'
    logTestFailure('provider', reason, error)
    return { ok: false, reason }
  }
}

const maxMcpTestResponseBytes = 1_000_000
const mcpTestCloseTimeoutMs = 3_000

/**
 * Connect to an MCP server, list its tools and close. An SSE server never gets a key: it posts to
 * an endpoint it advertises, which the key isn't bound to, so the caller refuses that first. The
 * reply is a reason code, never the error's message, which can quote the URL or a body.
 */
export const testOrgMcpUpstream = async (
  { type, url, key }: { type: OrgMcpServerType; url: string; key: string | null },
  deps: OrgUpstreamDeps = {},
): Promise<OrgMcpServerTestResult> => {
  // What the transport's requests met, since the client's own error doesn't say.
  const observed = { unauthorized: false, failure: null as OrgMcpServerTestFailure | null }
  const orgFetch = createOrgUpstreamFetch(deps)
  const observedFetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      const response = await orgFetch(input, init)
      observed.unauthorized ||= response.status === 401 || response.status === 403
      return response
    } catch (error) {
      observed.failure ??= isOrgUpstreamBlocked(error) ? 'blocked' : 'connection'
      throw error
    }
  }
  const transportFetch = createMcpFetch(Object.assign(observedFetch, { preconnect: orgFetch.preconnect }), {
    maxResponseBytes: maxMcpTestResponseBytes,
    closeTimeoutMs: mcpTestCloseTimeoutMs,
  })
  try {
    const tools = await withDeadline(orgUpstreamTimeoutMs, async (signal) => {
      const client = await createMCPClient({
        transport: {
          type,
          url,
          headers: key ? { authorization: `Bearer ${key}` } : {},
          redirect: 'error',
          fetch: transportFetch,
        },
        initializationOptions: { signal },
        clientName: 'thunderbolt-admin-test',
      })
      try {
        return (await client.listTools({ options: { signal } })).tools.map((tool) => tool.name)
      } finally {
        void client.close()
      }
    })
    return { ok: true, tools }
  } catch (error) {
    const reason = observed.unauthorized ? 'unauthorized' : (observed.failure ?? 'protocol')
    logTestFailure('mcp', reason, error)
    return { ok: false, reason }
  }
}
