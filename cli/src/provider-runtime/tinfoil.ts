/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SharedModel } from '../../../shared/models.ts'
import {
  buildConfidentialModel,
  isConfidentialModelError,
  resolveConfidentialModelCompatibility,
} from '../../../shared/agent-core/confidential-model.ts'
import { inferenceModelHeader } from '../../../shared/inference-usage.ts'
import {
  reasoningEfforts,
  resolveReasoningEffort,
  noReasoningEffort,
  type ReasoningCapabilities,
  type ReasoningEffort,
} from '../../../shared/reasoning-effort.ts'
import { SecureClient } from 'tinfoil'
import { clampThinkingLevel } from '@earendil-works/pi-ai'
import { apiBaseUrl, backendHeaders, isSecureCloudUrl } from '../auth/config.ts'
import { abortable } from '../lib/abort.ts'
import { translateAppVersionRejection } from '../update/version-gate.ts'
import { isSessionRejection } from './session-rejection.ts'
import { providerRuntimeError } from './types.ts'
import type { AccountFetch, PreparedPiBinding, ProviderRuntimeError, SessionCredential } from './types.ts'
import { loadTinfoilReasoningCapabilities } from './tinfoil-catalog.ts'

type TinfoilBindingError = Error & ProviderRuntimeError

const providerId = 'thunderbolt'
const sdkPlaceholderCredential = 'thunderbolt-session'

export type CreateTinfoilBindingOptions = {
  readonly credential: SessionCredential
  readonly model: SharedModel
  /** Whether to send images; known only from the catalog the model came from. */
  readonly supportsImages: boolean
  readonly onStoredSessionRejected: () => Promise<void>
  readonly createSecureClient?: (options: ConstructorParameters<typeof SecureClient>[0]) => SecureClient
  readonly loadReasoningCapabilities?: (modelId: string) => Promise<ReasoningCapabilities>
  readonly advisorySignal?: AbortSignal
}

/** Build a non-secret preparation error for malformed confidential state. */
const invalidTinfoilConfigError = (message: string): TinfoilBindingError =>
  providerRuntimeError('config-invalid', message)

/** Encode the validated 256-bit installation secret in Tinfoil's expected lower-case form. */
const cacheSecretHex = (secret: Uint8Array): string => Buffer.from(secret).toString('hex')

/**
 * Replace every caller-controlled auth header with the stored session bearer, and report a
 * backend session rejection before the SDK reads the response, so the error shown at turn
 * end already sees the expired session.
 */
const authenticatedSecureFetch =
  (
    credential: SessionCredential,
    model: string,
    getClient: () => SecureClient | null,
    onStoredSessionRejected: () => Promise<void>,
  ): AccountFetch =>
  async (input, init) => {
    const client = getClient()
    if (client === null) throw new Error('Tinfoil binding is disposed.')
    const headers = backendHeaders(init?.headers)
    headers.set(inferenceModelHeader, model)
    headers.delete('authorization')
    headers.delete('x-api-key')
    headers.set('authorization', `Bearer ${credential.bearer}`)
    const response = await translateAppVersionRejection(
      await client.fetch(input instanceof Request ? input.url : String(input), { ...init, headers }),
    )
    if (!(await isSessionRejection(response))) return response
    try {
      await onStoredSessionRejected()
    } catch (error) {
      // A throw here would reach the SDK as a connection error, which it retries.
      console.error('Stored session rejection handling failed.', error)
    }
    return response
  }

/** Prepare one session-bound confidential model for the Pi harness. */
export const createTinfoilBinding = async (options: CreateTinfoilBindingOptions): Promise<PreparedPiBinding> => {
  if (
    !(options.credential.userCacheSecret instanceof Uint8Array) ||
    options.credential.userCacheSecret.byteLength !== 32
  ) {
    throw invalidTinfoilConfigError('The confidential cache secret must contain exactly 32 bytes.')
  }
  if (options.model.isConfidential !== 1) {
    throw invalidTinfoilConfigError(`Managed model "${options.model.model}" does not use confidential transport.`)
  }
  if (!isSecureCloudUrl(options.credential.backendUrl)) {
    throw invalidTinfoilConfigError(
      'Confidential backend URL must use https (or loopback http) without credentials, a query, or a fragment.',
    )
  }
  // A model an admin added carries no vendor and runs as a generic chat model; a seeded one must resolve.
  if (options.model.vendor !== null) {
    try {
      resolveConfidentialModelCompatibility({ modelId: options.model.model, vendor: options.model.vendor })
    } catch (error) {
      if (error instanceof Error && isConfidentialModelError(error, 'compatibility-missing')) {
        throw invalidTinfoilConfigError(error.message)
      }
      throw error
    }
  }

  const capabilities = await (async () => {
    try {
      options.advisorySignal?.throwIfAborted()
      return await abortable(
        (options.loadReasoningCapabilities ?? loadTinfoilReasoningCapabilities)(options.model.model),
        options.advisorySignal,
      )
    } catch (error) {
      // Discovery is advisory. Keep Pi's existing inference behavior without advertising unverified choices.
      console.warn('Could not discover Tinfoil reasoning capabilities; keeping provider defaults', error)
      return noReasoningEffort
    }
  })()
  const baseUrl = `${apiBaseUrl(options.credential.backendUrl)}/tinfoil`
  const createSecureClient = options.createSecureClient ?? ((clientOptions) => new SecureClient(clientOptions))
  let client: SecureClient | null = createSecureClient({
    baseURL: baseUrl,
    userCacheSecret: cacheSecretHex(options.credential.userCacheSecret),
  })
  const fetchFn = authenticatedSecureFetch(
    options.credential,
    options.model.model,
    () => client,
    options.onStoredSessionRejected,
  )

  const hasNativeEfforts = capabilities.efforts.length > 0
  let getReasoningEffort: () => ReasoningEffort | undefined = () => undefined
  const built = buildConfidentialModel({
    providerId,
    modelId: options.model.model,
    vendor: options.model.vendor,
    baseURL: baseUrl,
    apiKey: sdkPlaceholderCredential,
    fetch: fetchFn,
    getReasoningEffort: () => getReasoningEffort(),
    thinkingLevelMap: hasNativeEfforts
      ? Object.fromEntries(
          reasoningEfforts.map((effort) => [
            effort === 'none' ? 'off' : effort,
            capabilities.efforts.includes(effort) ? effort : null,
          ]),
        )
      : undefined,
    reasoning: true,
    contextWindow: options.model.contextWindow ?? undefined,
    supportsImages: options.supportsImages,
  })
  const provider = built.models.getProvider(providerId)
  if (!provider) throw new Error('Tinfoil provider construction failed.')
  const dispose: PreparedPiBinding['dispose'] = async () => {
    if (client === null) return
    const activeClient = client
    client = null
    activeClient.reset()
  }

  return {
    providerId,
    wireModel: options.model.model,
    persistsCredentialStatus: false,
    piModel: built.model,
    reasoningCapabilities: capabilities,
    install: (models) => models.setProvider(provider),
    attach: (harness) => {
      getReasoningEffort = () => {
        const level = clampThinkingLevel(built.model, harness.getThinkingLevel())
        return resolveReasoningEffort(level === 'off' ? 'none' : level, capabilities)
      }
      return () => {
        getReasoningEffort = () => undefined
      }
    },
    dispose,
  }
}
