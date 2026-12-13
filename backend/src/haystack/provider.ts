/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildWebSocketUrl } from '@/agents'
import { createStandaloneLogger } from '@/config/logger'
import type { Settings } from '@/config/settings'
import { haystackPipelinesEnvSchema } from './types'

/** The socket a Haystack pipeline agent is reached at on this backend, built from the incoming request. */
export const haystackPipelineUrl = (request: Request, pipelineId: string) =>
  buildWebSocketUrl(request, `/haystack/ws?pipeline=${encodeURIComponent(pipelineId)}`)

/**
 * Parse `HAYSTACK_PIPELINES` from settings. The env var is a JSON-encoded
 * array of {@link haystackPipelinesEnvSchema} entries. Empty / missing values
 * return `[]`. A malformed value also returns `[]` but is logged at WARN —
 * silent dropping would hide a deployment-side typo, but throwing would
 * fail the boot import for an unrelated typo.
 */
export const parsePipelinesEnv = (settings: Settings) => {
  const raw = settings.haystackPipelines.trim()
  if (raw.length === 0) {
    return []
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (err) {
    const log = createStandaloneLogger(settings)
    log.warn({ err }, 'HAYSTACK_PIPELINES is not valid JSON; ignoring')
    return []
  }
  const result = haystackPipelinesEnvSchema.safeParse(parsedJson)
  if (!result.success) {
    const log = createStandaloneLogger(settings)
    log.warn({ issues: result.error.issues }, 'HAYSTACK_PIPELINES schema mismatch; ignoring')
    return []
  }
  return result.data
}
