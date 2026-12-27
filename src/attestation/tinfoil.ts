/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { EnclaveHTTPClient, RouterHTTPClient, type EHBP, type RouterOptions, type VerificationReport } from 'tinfoil'
import { getErrorName } from '@/lib/error-utils'
import { withDeadline } from '@/lib/timeout'
import type { AttestationEvidence, AttestationReporter } from './types'

/** Clients only resolve reports of verifications that passed, whose `verifiedFacts` are always set. */
export type TinfoilVerification = VerificationReport
type HttpClient = Pick<RouterHTTPClient, 'fetch' | 'baseURL' | 'enclave' | 'ensureVerified' | 'close'>
type Options = Omit<RouterOptions, 'transport'> & Omit<EHBP, 'kind'> & { enclave?: { host: string; repo: string } }

/** Format only the public registers attested by the verifier, without channel keys. */
export const tinfoilMeasurement = (verification: TinfoilVerification): string => {
  const { platform, ...registers } = verification.verifiedFacts!.toJSON().enclave_measurement
  return [platform, ...Object.entries(registers).map(([register, value]) => `${register}: ${value}`)].join('\n')
}

/** Translate a currently valid SDK verification, after its transport has bound the verified keys. */
export const readTinfoilEvidence = (verification: TinfoilVerification, enclave: string): AttestationEvidence => ({
  provider: 'Tinfoil',
  verifiedAt: verification.metadata.verifiedAt.getTime(),
  endpoint: enclave,
  checks: ['hardware', 'code', 'measurement', 'channel'],
  details: [
    { label: 'source', value: verification.verifiedFacts!.configRepo },
    { label: 'release', value: verification.verifiedFacts!.codeDigest },
    { label: 'measurement', value: tinfoilMeasurement(verification) },
  ],
})

/** Keep vendor crypto and retry logic in the SDK while owning UI evidence and the client's lifetime. */
export class AttestedTinfoilClient {
  private readonly lifetime = new AbortController()
  private verification: TinfoilVerification | undefined
  private verifying: Promise<TinfoilVerification> | undefined
  private expiration: ReturnType<typeof setTimeout> | undefined
  private failure: unknown
  readonly baseURL: string
  readonly enclave: string

  constructor(
    private readonly client: HttpClient,
    private readonly reporter: AttestationReporter,
    private readonly timeoutMs: number,
    baseURL = client.baseURL.replace(/\/$/, ''),
  ) {
    this.baseURL = baseURL
    this.enclave = client.enclave
  }

  /** Creates a verified SDK client, explicitly retaining sealed HTTP bodies on every platform. */
  static async create(
    { enclave, proxyURL, fetch, ...options }: Options,
    reporter: AttestationReporter,
    timeoutMs: number,
  ): Promise<AttestedTinfoilClient> {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])])
    const settings: RouterOptions = {
      ...options,
      transport: { kind: 'ehbp', proxyURL, fetch },
      signal,
      verificationCheck: async (verification) => {
        signal.throwIfAborted()
        // This callback precedes transport key binding. It cannot publish verified evidence.
        reporter.publish({ status: 'verifying' })
        await options.verificationCheck?.(verification)
      },
    }
    reporter.publish({ status: 'verifying' })
    const pending: Promise<HttpClient> = enclave
      ? // v2 collateral names a repository and v3 a registry project; Tinfoil uses the same name for both.
        EnclaveHTTPClient.create(
          enclave.host,
          { kind: 'eitherPin', repo: enclave.repo, project: enclave.repo },
          settings,
        )
      : RouterHTTPClient.create(settings)
    try {
      const client = await withDeadline(pending, timeoutMs, () => {
        const error = attestationTimeout(timeoutMs)
        controller.abort(error)
        return error
      })
      signal.throwIfAborted()
      const baseURL = proxyURL || enclave ? client.baseURL : new URL('v1/', client.baseURL).href
      const observed = new AttestedTinfoilClient(client, reporter, timeoutMs, baseURL.replace(/\/$/, ''))
      await observed.ensureVerified()
      return observed
    } catch (error) {
      controller.abort(error)
      reporter.publish({ status: 'failed', reason: failureReason(error) })
      reporter.close()
      // A factory may finish after its deadline; release that otherwise-unowned transport.
      void pending.then(
        (client) => client.close(),
        () => {},
      )
      throw error
    }
  }

  /** Reuses the SDK's checked cache; expired or rejected evidence is verified again with a bounded wait. */
  ensureVerified(): Promise<TinfoilVerification> {
    if (this.lifetime.signal.aborted) {
      return Promise.reject(this.failure ?? this.lifetime.signal.reason)
    }
    this.verifying ??= this.verify()
    return this.verifying
  }

  private async verify(): Promise<TinfoilVerification> {
    if (!this.verification || Date.now() >= this.verification.verifiedFacts!.freshnessExpiresAt!.getTime()) {
      this.reporter.publish({ status: 'verifying' })
    }
    const controller = new AbortController()
    try {
      const verification = await withDeadline(
        this.client.ensureVerified({ signal: AbortSignal.any([controller.signal, this.lifetime.signal]) }),
        this.timeoutMs,
        () => {
          const error = attestationTimeout(this.timeoutMs)
          controller.abort(error)
          return error
        },
      )
      this.lifetime.signal.throwIfAborted()
      // The SDK returns a new copy of the same report on every call, so object identity proves nothing.
      if (verification.metadata.verifiedAt.getTime() !== this.verification?.metadata.verifiedAt.getTime()) {
        this.verification = verification
        this.reporter.publish({ status: 'verified', evidence: readTinfoilEvidence(verification, this.enclave) })
        clearTimeout(this.expiration)
        this.expiration = setTimeout(
          () => {
            this.verification = undefined
            this.reporter.publish({ status: 'idle' })
          },
          Math.max(0, verification.verifiedFacts!.freshnessExpiresAt!.getTime() - Date.now()),
        )
      }
      return verification
    } catch (error) {
      this.fail(error)
      throw error
    } finally {
      this.verifying = undefined
    }
  }

  /** The SDK owns key-rejection replay; a failed attestation retires this client before another request. */
  readonly fetch: HttpClient['fetch'] = async (input, init) => {
    const callerSignal = init?.signal === undefined && input instanceof Request ? input.signal : init?.signal
    const signal = AbortSignal.any([this.lifetime.signal, ...(callerSignal ? [callerSignal] : [])])
    signal.throwIfAborted()
    await this.ensureVerified()
    signal.throwIfAborted()
    try {
      const response = await this.client.fetch(input, { ...init, signal })
      // Fetch may have verified the enclave again after a key rotation, so ask the SDK for the evidence once more.
      try {
        await this.ensureVerified()
      } catch (error) {
        await response.body?.cancel().catch(() => {})
        throw error
      }
      return this.watchBody(response)
    } catch (error) {
      throw this.failureFor(error)
    }
  }

  /** A later chunk that does not authenticate rejects the body read, after `fetch` has already resolved. */
  private watchBody(response: Response): Response {
    if (!response.body) {
      return response
    }
    const reader = response.body.getReader()
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
          } else {
            // WebKit can lose the abort of a combined signal, which leaves this read running after trust is lost.
            this.lifetime.signal.throwIfAborted()
            controller.enqueue(value)
          }
        } catch (error) {
          // A stream that errors in `pull` never calls its own `cancel`, so release the connection here.
          void reader.cancel(error).catch(() => {})
          throw this.failureFor(error)
        }
      },
      cancel: (reason) => reader.cancel(reason),
    })
    return new Response(body, response)
  }

  /** Losing trust ends every request on this client, so the others report that failure instead of a bare abort. */
  private failureFor(error: unknown): unknown {
    if (
      !this.failure &&
      typeof error === 'object' &&
      error !== null &&
      'category' in error &&
      error.category === 'attestation'
    ) {
      this.fail(error)
    }
    return this.failure ?? error
  }

  private fail(error: unknown): void {
    this.failure = error
    this.reporter.publish({ status: 'failed', reason: failureReason(error) })
    void this.close()
  }

  /** Revoke evidence immediately and release the SDK's resources, including after eviction or logout. */
  async close(): Promise<void> {
    this.lifetime.abort(this.failure)
    clearTimeout(this.expiration)
    this.verification = undefined
    if (!this.failure) {
      this.reporter.publish({ status: 'idle' })
    }
    this.reporter.close()
    await this.client.close()
  }
}

/** Keep timeout classification stable across SDK releases. */
const attestationTimeout = (timeoutMs: number): Error =>
  Object.assign(new Error(`Tinfoil attestation timed out after ${timeoutMs}ms`), {
    name: 'TinfoilAttestationTimeoutError',
  })

/** The UI distinguishes a bounded wait from rejected verification without exposing vendor details. */
const failureReason = (error: unknown) =>
  getErrorName(error) === 'TinfoilAttestationTimeoutError' ? ('timeout' as const) : ('verification' as const)
