/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { DeploymentConnectionReader } from '@/org/deployment-connections'
import { loadInferencePrice, type InferenceDatabase } from '@/inference/usage-ledger'
import { defaultModels, type SharedModel } from '@shared/defaults/models'
import { randomBytes } from 'node:crypto'
import OpenAI from 'openai'
import { SecureClient } from 'tinfoil'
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
  models?: readonly SharedModel[]
  database: InferenceDatabase
  /** The deployment's provider connections: a model whose connection is off or has no key is `not-configured`. */
  deploymentConnections: DeploymentConnectionReader
  /** Transport for the Anthropic OpenAI-compatible client (tests inject a fake). */
  fetchFn: typeof fetch
  /** Attested Tinfoil transport; defaults to a fresh SecureClient per run. */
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

/** The managed provider and upstream id a catalog model runs as; none for a model the deployment does not run. */
const probeIdentity = (model: SharedModel): { provider: 'anthropic' | 'tinfoil'; model: string } | undefined => {
  if (model.provider === 'thunderbolt' && model.model === 'opus-5-5') {
    return { provider: 'anthropic', model: 'claude-opus-5-5' }
  }
  return model.provider === 'tinfoil' && model.isConfidential === 1
    ? { provider: 'tinfoil', model: model.model }
    : undefined
}

/** Pair the encrypted transport with the enclave whose key was attested. */
const createConfidentialTransport = async () => {
  const secure = new SecureClient({ userCacheSecret: randomBytes(32).toString('hex') })
  await secure.ready()
  return { fetch: secure.fetch, baseURL: secure.getBaseURL()! }
}

/** Probe the selected catalog models (all by default) once; returns the failing ones (empty = all healthy). */
export const probeCatalogModels = async (deps: ModelProbeDeps): Promise<ModelProbeFailure[]> => {
  const models = deps.models ?? defaultModels
  const {
    database,
    deploymentConnections,
    fetchFn,
    timeoutMs = modelProbeTimeoutMs,
    concurrency = models.length,
  } = deps
  let confidentialTransport: Promise<NonNullable<ModelProbeDeps['confidentialTransport']>> | undefined
  const probe = async (model: SharedModel): Promise<ModelProbeFailure | null> => {
    const started = performance.now()
    let stage: ModelProbeFailure['stage'] = 'configuration'
    let upstreamStatus: number | undefined
    const identity = probeIdentity(model)
    const fail = (reason: ModelProbeFailureReason, error?: unknown): ModelProbeFailure => {
      const status = error instanceof OpenAI.APIError ? error.status : upstreamStatus
      const failure: ModelProbeFailure = {
        model: model.model,
        reason,
        provider: identity?.provider ?? model.provider,
        upstreamModel: identity?.model ?? model.model,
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
      if (!identity) {
        return fail('upstream-error')
      }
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
      // SDK attestation cannot be cancelled; bound the wait. Its key-rotation recovery is not a completion retry.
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
