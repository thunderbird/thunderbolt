/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildWebSocketUrl } from '@/agents'
import { createStandaloneLogger } from '@/config/logger'
import type { Settings } from '@/config/settings'
import { haystackServicesEnvSchema } from './types'

/** The socket a Haystack service agent is reached at on this backend, built from the incoming request. */
export const haystackServiceUrl = (request: Request, serviceId: string) =>
  buildWebSocketUrl(request, `/haystack/ws?service=${encodeURIComponent(serviceId)}`)

/**
 * Parse `HAYSTACK_SERVICES` from settings. The env var is a JSON-encoded
 * array of {@link haystackServicesEnvSchema} entries. Empty / missing values
 * return `[]`. A malformed value also returns `[]` but is logged at WARN —
 * silent dropping would hide a deployment-side typo, but throwing would
 * fail the boot import for an unrelated typo.
 */
export const parseServicesEnv = (settings: Settings) => {
  const raw = settings.haystackServices.trim()
  if (raw.length === 0) {
    return []
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (err) {
    const log = createStandaloneLogger(settings)
    log.warn({ err }, 'HAYSTACK_SERVICES is not valid JSON; ignoring')
    return []
  }
  const result = haystackServicesEnvSchema.safeParse(parsedJson)
  if (!result.success) {
    const log = createStandaloneLogger(settings)
    log.warn({ issues: result.error.issues }, 'HAYSTACK_SERVICES schema mismatch; ignoring')
    return []
  }
  return result.data
}
