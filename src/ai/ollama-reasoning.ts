/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { z } from 'zod'
import { http } from '@/lib/http'
import { fetch as baseFetch } from '@/lib/fetch'
import { isLoopbackHost } from '@/lib/mcp-url-validation'
import { bindModelProvider } from '@/providers/model-connection'
import type { Model } from '@/types'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import {
  isReasoningEffort,
  noReasoningEffort,
  reasoningEfforts,
  type ReasoningCapabilities,
  type ReasoningEffort,
} from '@shared/reasoning-effort'

const metadataSchema = z.object({
  capabilities: z.array(z.string()).optional(),
  thinking: z
    .object({ values: z.array(z.union([z.boolean(), z.string()])), default: z.union([z.boolean(), z.string()]) })
    .optional(),
})

/** Only the configured loopback server, with its standard Ollama/OpenAI paths.
 * Do not probe other hosts, paths, or ports, or follow redirects. */
export const ollamaMetadataUrl = (url: string | null | undefined): URL | undefined => {
  if (!url || !URL.canParse(url)) {
    return undefined
  }
  const parsed = new URL(url)
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    !isLoopbackHost(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !['', '/v1'].includes(parsed.pathname.replace(/\/+$/, ''))
  ) {
    return undefined
  }
  return new URL('/api/show', parsed.origin)
}

/** Translate only advertised values to the OpenAI-compatible reasoning_effort field.
 * Ollama's OpenAI bridge maps none to false and high to true for boolean-only models. */
export const parseOllamaReasoningCapabilities = (metadata: unknown): ReasoningCapabilities => {
  const parsed = metadataSchema.safeParse(metadata)
  if (!parsed.success || !parsed.data.capabilities?.includes('thinking') || !parsed.data.thinking) {
    return noReasoningEffort
  }
  const { values, default: nativeDefault } = parsed.data.thinking
  const named = values.filter((value): value is ReasoningEffort => isReasoningEffort(value) && value !== 'none')
  const toggle = named.length === 0 && values.includes(true) && values.includes(false)
  const efforts = reasoningEfforts.filter((effort) =>
    effort === 'none' ? values.includes(false) : toggle ? effort === 'high' : named.includes(effort),
  )
  if (efforts.length < 2) {
    return noReasoningEffort
  }
  const mappedDefault =
    nativeDefault === false || nativeDefault === 'off' || nativeDefault === 'none'
      ? 'none'
      : nativeDefault === true && toggle
        ? 'high'
        : nativeDefault
  const defaultEffort = isReasoningEffort(mappedDefault) && efforts.includes(mappedDefault) ? mappedDefault : undefined
  return { efforts, ...(toggle ? { kind: 'toggle' as const } : {}), ...(defaultEffort ? { defaultEffort } : {}) }
}

/** Cache successful metadata per bound endpoint/model. Never cache network failures;
 * a stopped Ollama instance must not prevent normal inference or future discovery. */
export const createOllamaReasoningLoader = () => {
  const cache = new Map<string, { expiresAt: number; result: Promise<ReasoningCapabilities> }>()
  let cachedIdentity: AbortSignal | undefined
  return async (input: Model): Promise<ReasoningCapabilities> => {
    if (input.provider !== 'custom') {
      return noReasoningEffort
    }
    try {
      const identity = getIdentitySignal()
      if (identity !== cachedIdentity) {
        cache.clear()
        cachedIdentity = identity
      }
      const { model, wrapFetch, binding } = await bindModelProvider(input)
      const endpoint = ollamaMetadataUrl(model.url)
      if (!endpoint) {
        return noReasoningEffort
      }
      const key = JSON.stringify([endpoint.href, model.model, model.id, binding?.connectionId, binding?.revision])
      const existing = cache.get(key)
      if (existing && existing.expiresAt > Date.now()) {
        return await existing.result
      }
      const result = http
        .post(endpoint.href, {
          json: { model: model.model },
          // No app or cloud credentials, no prompt/history, no inference request.
          credentials: 'omit',
          redirect: 'error',
          signal: AbortSignal.any([identity, AbortSignal.timeout(3_000)]),
          fetch: wrapFetch(baseFetch),
        })
        .json()
        .then(parseOllamaReasoningCapabilities)
      cache.set(key, { expiresAt: Date.now() + 300_000, result })
      if (cache.size > 64) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) {
          cache.delete(oldest)
        }
      }
      try {
        return await result
      } catch {
        if (cache.get(key)?.result === result) {
          cache.delete(key)
        }
        return noReasoningEffort
      }
    } catch {
      return noReasoningEffort
    }
  }
}
