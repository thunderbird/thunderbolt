/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DeploymentConnectionReader } from '@/org/deployment-connections'
import { loadInferencePrice, type InferenceDatabase } from '@/inference/usage-ledger'
import type { ProbeTarget } from '@/org/builtin-models'
import { randomBytes } from 'node:crypto'
import OpenAI from 'openai'
import { RouterHTTPClient } from 'tinfoil'
import { openAIEnvDefaultsOff, withWireHeaders } from '@/org/model-upstream'
import { managedProviderBaseUrl } from './client'

export type ModelProbeFailureReason = 'no-text' | 'timeout' | 'upstream-error' | 'missing-price' | 'not-configured'
export type ModelProbeFailure = {
  model: string
  reason: ModelProbeFailureReason
  provider: string
  upstreamModel: string
  elapsedMs: number
  stage: 'configuration' | 'price' | 'attestation' | 'completion'
  upstreamStatus?: number
}
export type ModelProbeDeps = {
  /** The seeded models to probe, each with the managed identity it runs as. */
  models: readonly ProbeTarget[]
  database: InferenceDatabase
  /** The deployment's provider connections: a model whose connection is missing or has no key is `not-configured`. */
  deploymentConnections: DeploymentConnectionReader
  /** Transport for the Anthropic OpenAI-compatible client (tests inject a fake). */
  fetchFn: typeof fetch
  /** Attested Tinfoil transport; defaults to a fresh RouterHTTPClient per run. */
  confidentialTransport?: { fetch: typeof fetch; baseURL: string }
  logger?: { warn: (context: Record<string, string | number>, message: string) => void }
  /** Per-model deadline, default 30_000. */
  timeoutMs?: number
  /** Max models probed at once; default all, so one slow upstream adds one deadline, not one per batch. */
  concurrency?: number
}

const modelProbeTimeoutMs = 30_000
// A 256-token ceiling leaves room for reasoning models to answer; smaller budgets returned no text live.
const modelProbeMaxTokens = 256

/** Pair the encrypted transport with the enclave whose key was attested. */
export const createConfidentialTransport = async () => {
  const client = await RouterHTTPClient.create({
    transport: { kind: 'ehbp' },
    userCacheSecret: randomBytes(32).toString('hex'),
  })
  return { fetch: client.fetch as typeof fetch, baseURL: new URL('v1/', client.baseURL).href }
}

/** Probe the given built-in models once; returns the failing ones (empty = all healthy). */
export const probeCatalogModels = async (deps: ModelProbeDeps): Promise<ModelProbeFailure[]> => {
  const {
    models,
    database,
    deploymentConnections,
    fetchFn,
    timeoutMs = modelProbeTimeoutMs,
    concurrency = models.length,
  } = deps
  let confidentialTransport: Promise<NonNullable<ModelProbeDeps['confidentialTransport']>> | undefined
  const probe = async ({ model: slug, identity }: ProbeTarget): Promise<ModelProbeFailure | null> => {
    const started = performance.now()
    let stage: ModelProbeFailure['stage'] = 'configuration'
    let upstreamStatus: number | undefined
    const fail = (reason: ModelProbeFailureReason, error?: unknown): ModelProbeFailure => {
      const status = error instanceof OpenAI.APIError ? error.status : upstreamStatus
      const failure: ModelProbeFailure = {
        model: slug,
        reason,
        provider: identity.provider,
        upstreamModel: identity.model,
        elapsedMs: Math.round(performance.now() - started),
        stage,
        ...(status === undefined ? {} : { upstreamStatus: status }),
      }
      deps.logger?.warn({ event: 'deep_health_model_probe_failed', ...failure }, 'Model health probe failed')
      return failure
    }
    const signal = AbortSignal.timeout(timeoutMs)
    const deadline = Promise.withResolvers<never>()
    const abort = () => deadline.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      const connection = await deploymentConnections(identity.provider)
      if (!connection) {
        return fail('not-configured')
      }
      stage = 'price'
      if (!(await Promise.race([loadInferencePrice(database, identity), deadline.promise]))) {
        return fail('missing-price')
      }
      signal.throwIfAborted()
      const isDirect = identity.provider !== 'tinfoil'
      stage = isDirect || deps.confidentialTransport ? 'completion' : 'attestation'
      const transport =
        identity.provider === 'anthropic'
          ? {
              fetch: fetchFn,
              baseURL: managedProviderBaseUrl(identity.provider, connection.url),
            }
          : (deps.confidentialTransport ??
            (await Promise.race([(confidentialTransport ??= createConfidentialTransport()), deadline.promise])))
      signal.throwIfAborted()
      stage = 'completion'
      const client = new OpenAI({
        apiKey: connection.key,
        baseURL: transport.baseURL,
        ...openAIEnvDefaultsOff,
        // Only the wire's headers and the stored key go out, whatever the SDK took from the server's env.
        fetch: withWireHeaders(transport.fetch, { wire: 'openai', key: connection.key }),
        maxRetries: 0,
      })
      const request: OpenAI.ChatCompletionCreateParamsNonStreaming & { thinking?: { type: 'disabled' } } = {
        model: identity.model,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        stream: false,
        max_tokens: modelProbeMaxTokens,
      }
      if (!isDirect) {
        request.thinking = { type: 'disabled' }
      }
      // The SDK's key-rotation recovery is not a completion retry.
      const { data, response } = await Promise.race([
        client.chat.completions.create(request, { signal }).withResponse(),
        deadline.promise,
      ])
      upstreamStatus = response.status
      const content = data.choices[0]?.message?.content as string | { type: string; text?: string }[] | null | undefined
      const text = Array.isArray(content)
        ? content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('')
        : content
      return text?.trim() ? null : fail('no-text')
    } catch (error) {
      return fail(signal.aborted ? 'timeout' : 'upstream-error', error)
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }
  const queue = models.entries()
  const results: (ModelProbeFailure | null)[] = []
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (const [index, model] of queue) {
        results[index] = await probe(model)
      }
    }),
  )
  return results.filter((result): result is ModelProbeFailure => result !== null)
}
