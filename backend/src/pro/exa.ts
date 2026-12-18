/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { safeErrorHandler } from '@/middleware/error-handling'
import type { DeploymentConnectionLogger, DeploymentConnectionReader } from '@/org/deployment-connections'
import { Elysia, t } from 'elysia'
import { Exa } from 'exa-js'
import type { FetchContentResponse } from './types'

/**
 * An Exa client on the stored Exa connection, built per request so a key an admin changes applies at once, or
 * null when the connection is off or has no key. The key is never empty, so exa-js never reads `EXA_API_KEY`.
 */
export const getExaClient = async (connections: DeploymentConnectionReader): Promise<Exa | null> => {
  const connection = await connections('exa')
  // The stored root ends in a slash, and exa-js appends `/search` to it.
  return connection ? new Exa(connection.key, connection.url.replace(/\/+$/, '')) : null
}

let loggedExaUnconfigured = false

/** Logs once per process that the Exa connection is off or has no key, so a 503 has a visible cause. */
export const logExaUnconfigured = (log?: DeploymentConnectionLogger) => {
  if (loggedExaUnconfigured) {
    return
  }
  loggedExaUnconfigured = true
  log?.warn({ event: 'exa_not_configured' }, 'Exa connection is off or has no key; search and fetch return 503')
}

/** Elysia plugin serving `/fetch-content` through the Exa client `resolveClient` gives for each request. */
export const createExaPlugin = (
  resolveClient: () => Promise<Pick<Exa, 'getContents'> | null>,
  log?: DeploymentConnectionLogger,
) =>
  new Elysia({ name: 'exa' }).onError(safeErrorHandler).post(
    '/fetch-content',
    async ({ body, set }): Promise<FetchContentResponse> => {
      const exaClient = await resolveClient()
      if (!exaClient) {
        logExaUnconfigured(log)
        set.status = 503
        return { data: null, success: false, error: 'Fetch content service is not configured.' }
      }

      const defaultMaxChars = 16_000
      const hardCap = 64_000
      const minChars = 1_000
      const requestedMax = body.max_length ?? defaultMaxChars
      const maxCharacters = Math.min(Math.max(requestedMax, minChars), hardCap)

      const response = await exaClient.getContents([body.url], {
        livecrawlTimeout: 5_000,
        extras: { imageLinks: 1 },
        text: { maxCharacters },
      })

      const result = response.results[0]
      const status = response.statuses?.find(({ id }) => id === result?.id)
      if (!result?.text?.trim() || (status && status.status !== 'success')) {
        return { data: null, success: false, error: 'Source did not load or returned no usable text.' }
      }

      // Use >= as a conservative check: if Exa returns exactly maxCharacters,
      // the original content was likely longer and got truncated by Exa's API
      const isTruncated = result.text.length >= maxCharacters

      // If truncated and not at hard cap, suggest fetching more
      const truncationHint =
        isTruncated && maxCharacters < hardCap
          ? `\n\n[Content truncated. Call fetch_content with max_length=${Math.min(maxCharacters * 2, hardCap)} for more.]`
          : ''

      return {
        data: {
          ...result,
          text: result.text + truncationHint,
          isTruncated,
        },
        success: true,
      }
    },
    {
      body: t.Object({
        url: t.String(),
        max_length: t.Optional(t.Number()),
      }),
    },
  )
