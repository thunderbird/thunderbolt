/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { withDeadline } from '@/utils/deadline'
import { BlockedUrlError, createSafeFetch, type DnsLookup } from '@/utils/url-validation'
import type {
  OrgConnectionTestFailure,
  OrgConnectionTestResult,
  OrgCreatableProviderType,
} from '@shared/org-connections'
import { redirectStatuses } from '@shared/proxy-protocol'
import { isLocalDevelopmentUrl } from './url'

/*
 * Calls from the backend to an org resource's upstream with its key. Every one goes through
 * `createOrgUpstreamFetch`, which never follows a redirect, so a key reaches only the URL it was
 * saved for. Nothing here reads an upstream body into a reply or a log.
 */

export type OrgUpstreamDeps = { fetchFn?: typeof fetch; dnsLookup?: DnsLookup }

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
 * a 3xx is cancelled unread and throws `OrgUpstreamRedirectError`.
 */
export const createOrgUpstreamFetch = ({ fetchFn = globalThis.fetch, dnsLookup }: OrgUpstreamDeps = {}) => {
  const safeFetch = createSafeFetch(fetchFn, dnsLookup)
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

/** Whether an upstream call failed on the SSRF guard or a redirect: the server is not one a key may go to. */
const isOrgUpstreamBlocked = (error: unknown) =>
  error instanceof BlockedUrlError || error instanceof OrgUpstreamRedirectError

type ProviderCheck = { path: string; headers: (key: string) => Record<string, string> }

const bearer = (key: string): Record<string, string> => ({ authorization: `Bearer ${key}` })

/**
 * An authenticated, unbilled read per provider, so a bad key fails. OpenRouter's `/models` is public,
 * so it reads `/key`. Fireworks' `/inference/v1/models` answered 401 both to a made-up key and to no
 * key (checked 2026-11-30), so it is a real key check.
 */
const providerChecks: Record<OrgCreatableProviderType, ProviderCheck> = {
  openai: { path: '/models', headers: bearer },
  anthropic: { path: '/v1/models', headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }) },
  openrouter: { path: '/key', headers: bearer },
  fireworks: { path: '/models', headers: bearer },
  custom: { path: '/models', headers: bearer },
}

/**
 * Log a failed test by reason and error class only: an error's message can quote the URL or the
 * upstream's body, and with them the key.
 */
const logTestFailure = (test: 'provider' | 'mcp', reason: string, error: unknown) =>
  console.warn('Org upstream test failed', {
    test,
    reason,
    errorClass: error instanceof Error ? error.constructor.name : typeof error,
  })

const statusFailure = (status: number): OrgConnectionTestFailure | null => {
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
 * never the upstream's body.
 */
export const testOrgProviderUpstream = async (
  { provider, url, key }: { provider: OrgCreatableProviderType; url: string; key: string | null },
  deps: OrgUpstreamDeps = {},
): Promise<OrgConnectionTestResult> => {
  const check = providerChecks[provider]
  const orgFetch = createOrgUpstreamFetch(deps)
  try {
    const response = await withDeadline(orgUpstreamTimeoutMs, (signal) =>
      orgFetch(`${url.replace(/\/+$/, '')}${check.path}`, { headers: key ? check.headers(key) : {}, signal }),
    )
    await response.body?.cancel()
    const reason = statusFailure(response.status)
    return reason ? { ok: false, reason } : { ok: true }
  } catch (error) {
    const reason = isOrgUpstreamBlocked(error) ? 'blocked' : 'connection'
    logTestFailure('provider', reason, error)
    return { ok: false, reason }
  }
}
