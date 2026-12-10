/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { QueryClient } from '@tanstack/react-query'
import { getActiveLocale } from '@/i18n/active-locale'
import { appVersionHeader } from '@/lib/app-version'
import { handleAppVersionUnsupported } from '@/lib/app-version-unsupported'
import {
  createClient,
  HttpError,
  isFetchNetworkError,
  makeResponsePromise,
  type HttpClient,
  type RequestOptions,
} from '@/lib/http'
import type { AdminPassSource } from './admin-pass'
import { adminQueryKeys } from './query-keys'

/** Why the admin server couldn't answer: there is none, it's unreachable, or the browser blocks it. */
export type AdminServerProblem = 'not_configured' | 'unreachable' | 'local_network_access_denied'

/** An admin request that never reached the admin server: there is none, or it can't be reached. */
export class AdminServerUnavailableError extends Error {
  constructor(
    readonly problem: AdminServerProblem,
    options?: ErrorOptions,
  ) {
    super(`Admin server: ${problem}`, options)
    this.name = 'AdminServerUnavailableError'
  }
}

/**
 * The retry rule for admin reads: an admin server that never answered doesn't heal in seconds, and
 * the list's error state offers Try again, so it isn't retried; other failures get TanStack's
 * default of 3 retries.
 */
export const retryAdminQuery = (failureCount: number, error: Error) =>
  !(error instanceof AdminServerUnavailableError) && failureCount < 3

/** Applies the retry rule to every admin read (all keys start with `['admin']`) on this client. */
export const setAdminQueryDefaults = (queryClient: QueryClient) =>
  queryClient.setQueryDefaults(adminQueryKeys.all, { retry: retryAdminQuery })

/**
 * Whether Chrome's Local Network Access permission is blocked for this site: a public page calling
 * a private-network host, such as the admin server on the org's private network. Other browsers
 * don't know the permission and throw, which reads as not blocked.
 */
export const isLocalNetworkAccessDenied = async (): Promise<boolean> => {
  try {
    const status = await navigator.permissions.query({ name: 'local-network-access' as PermissionName })
    return status.state === 'denied'
  } catch {
    return false
  }
}

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

type AdminHttpOptions = {
  fetch?: Fetch
  /** Read on a network failure, to tell a blocked browser from an unreachable server. */
  localNetworkAccessDenied?: () => Promise<boolean>
}

type Method = keyof HttpClient

/**
 * How long an admin read waits for an answer before the server counts as unreachable. A healthy
 * admin server answers in well under a second, so 20 s allows a slow query without leaving a
 * dropped connection (VPN off) on the skeleton for the browser's own minute-plus timeout. Writes
 * have none: aborting one mid-flight can leave it applied while the screen says it failed.
 */
export const adminReadTimeoutMs = 20_000

/**
 * An `HttpClient` for the admin server at `adminApiUrl`, taking paths relative to it. It is its own
 * client, not the app's: a request carries the admin pass, `X-App-Version` and `X-App-Language`,
 * and nothing else of the app's session (no cookie, no app token, no device headers), wherever
 * `ADMIN_API_URL` points. Its 401s sign no one out: one mints a new pass and retries once. Only a
 * 426 reaches the app, whose upgrade screen takes over as it does for the app's own backend.
 */
export const createAdminHttpClient = (
  adminApiUrl: string | null,
  passSource: AdminPassSource,
  { fetch, localNetworkAccessDenied = isLocalNetworkAccessDenied }: AdminHttpOptions = {},
): HttpClient => {
  const client = adminApiUrl ? createClient({ prefixUrl: adminApiUrl, credentials: 'omit', fetch }) : null

  const send = async (admin: HttpClient, method: Method, path: string, options: RequestOptions, pass: string) => {
    const headers = {
      ...options.headers,
      ...appVersionHeader(),
      'X-App-Language': getActiveLocale(),
      Authorization: `Bearer ${pass}`,
    }
    try {
      const timeout = method === 'get' ? adminReadTimeoutMs : undefined
      return await admin[method](path, { ...options, headers, timeout: options.timeout ?? timeout })
    } catch (error) {
      // The client's own timeout aborts with a TimeoutError; a caller's cancellation does not.
      if (error instanceof DOMException && error.name === 'TimeoutError' && !options.signal?.aborted) {
        throw new AdminServerUnavailableError('unreachable', { cause: error })
      }
      if (error instanceof Error && isFetchNetworkError(error)) {
        const problem = (await localNetworkAccessDenied()) ? 'local_network_access_denied' : 'unreachable'
        throw new AdminServerUnavailableError(problem, { cause: error })
      }
      if (error instanceof HttpError && error.response.status === 426) {
        const body = (await error.response
          .clone()
          .json()
          .catch(() => undefined)) as { code?: string; minAppVersion?: string } | undefined
        handleAppVersionUnsupported(426, body)
      }
      throw error
    }
  }

  const request = async (method: Method, path: string, options: RequestOptions = {}) => {
    if (!client) {
      throw new AdminServerUnavailableError('not_configured')
    }
    // The client sends an absolute URL as it is, so a path can't be one, or the pass would leave.
    if (/^https?:\/\//i.test(path)) {
      throw new Error('Admin requests take a path under the admin server, not a URL')
    }
    // A refused mint (signed out, not an admin) throws from here, before the admin server is asked.
    const pass = await passSource.get()
    try {
      return await send(client, method, path, options, pass)
    } catch (error) {
      if (!(error instanceof HttpError) || error.response.status !== 401) {
        throw error
      }
      // The pass lapsed, or its session changed: replace it once, then let a second 401 stand.
      return send(client, method, path, options, await passSource.renew(pass))
    }
  }

  return {
    get: (path, options) => makeResponsePromise(request('get', path, options)),
    head: (path, options) => makeResponsePromise(request('head', path, options)),
    post: (path, options) => makeResponsePromise(request('post', path, options)),
    put: (path, options) => makeResponsePromise(request('put', path, options)),
    patch: (path, options) => makeResponsePromise(request('patch', path, options)),
    delete: (path, options) => makeResponsePromise(request('delete', path, options)),
  }
}
