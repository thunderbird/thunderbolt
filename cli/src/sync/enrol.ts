/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  approvalSessionTtlMs,
  type FetchEnvelopeResponse,
  type MyApprovalSessionResponse,
} from '../../../shared/e2ee-types.ts'
import {
  createApprovalCommitment,
  createApprovalNonce,
  createApprovalSessionId,
  deriveApprovalCode,
} from '../../../shared/sync/crypto/device-approval-code.ts'
import { DecryptionError, DeviceApprovalError } from '../../../shared/sync/crypto/errors.ts'
import { captureKeyStorageLifetime } from '../../../shared/sync/keys/lifetime.ts'
import { AKAnchorError, createNewDeviceApproval } from '../../../shared/sync/keys/new-device.ts'
import { ensureRegisteredSession, cliDeviceMetadata, type CliDeviceMetadata } from '../auth/account-client.ts'
import { resolveAccountCredential } from '../auth/token-store.ts'
import { isProviderRuntimeError } from '../provider-runtime/types.ts'
import type {
  AccountFetch,
  CommandOutcome,
  ProviderManagerIO,
  ResolvedAccountCredential,
  SessionCredential,
} from '../provider-runtime/types.ts'
import { createDeviceKeys } from './device-keys.ts'
import {
  BackendNetworkError,
  BackendRequestError,
  cancelPending,
  createBackendClient,
  fetchEncryptionMetadata,
  fetchMyApprovalSession,
  fetchMyEnvelope,
  fetchWrappedKeys,
  getSessionUserId,
  registerDevice,
  revealApprovalSession,
  startApprovalSession,
  type BackendClient,
} from './encryption-client.ts'
import { forgetRevokedDevice, isDeviceRevoked, revokedMessage } from './revocation.ts'

type SyncIO = Pick<ProviderManagerIO, 'write'>

export type SyncDependencies = {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly fetchFn: AccountFetch
  readonly metadata: CliDeviceMetadata
  readonly resolveAccountCredential: (
    env: Readonly<Record<string, string | undefined>>,
  ) => Promise<ResolvedAccountCredential | null>
  readonly ensureRegisteredSession: typeof ensureRegisteredSession
  readonly pollIntervalMs: number
  readonly now: () => number
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** The same 3 s cadence as the app's approval polling. */
const pollIntervalMs = 3_000

/** Resolves after `ms`, or as soon as `signal` aborts. */
const sleepUntil = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const finish = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })

const defaultSyncDependencies = (): SyncDependencies => ({
  environment: process.env,
  fetchFn: fetch as AccountFetch,
  metadata: cliDeviceMetadata,
  resolveAccountCredential,
  ensureRegisteredSession,
  pollIntervalMs,
  now: Date.now,
  sleep: sleepUntil,
})

const loginFirst = 'Log in first: run /login.'
const patMessage = 'Encrypted sync needs a web login (THUNDERBOLT_TOKEN cannot approve a device). Run /login.'
const notSetUp =
  'Encrypted sync is not set up on this account. Turn it on in the Thunderbolt app first, then run /sync on again.'
const approvedMessage = 'Approved. This CLI now holds your account key and can sync encrypted data.'
const deniedMessage = 'The request was denied. Run /sync on to ask again.'
const expiredMessage = 'The approval request expired. Run /sync on to try again.'
const cancelledMessage = 'Approval request cancelled.'
const replacedMessage = 'A newer approval request replaced this one. Run /sync on to try again.'
const sessionInvalidMessage = 'Your Thunderbolt session is no longer valid. Run /login.'
const keyUnreadableMessage =
  'Could not open the account key sent to this CLI. Nothing was saved. Run /logout, then /login, then /sync on.'
const notTold = ' (the server could not be told; the request will expire on its own)'

const statusMessages = {
  notLoggedIn: 'Sync: not logged in. Run /login.',
  revoked:
    'Sync: revoked. This CLI was removed from your account and its keys were deleted. Run /login to sign in again.',
  approved: 'Sync: approved.',
  notEnrolled: 'Sync: not enrolled. Run /sync on to approve this CLI from a trusted device.',
  pending: 'Sync: pending approval. Run /sync on to show the approval code.',
  needsApproval: 'Sync: approval was reset on the server. Run /sync on to approve this CLI again.',
} as const

/** What one `/sync` command works with once the session is registered. */
type SyncContext = {
  readonly io: SyncIO
  readonly deps: SyncDependencies
  readonly session: SessionCredential
  readonly http: BackendClient
  readonly keys: ReturnType<typeof createDeviceKeys>
  readonly approval: ReturnType<typeof createNewDeviceApproval<BackendClient>>
}

/** Matches a failed backend request with the given HTTP status. */
const isStatus = (error: unknown, status: number): boolean =>
  error instanceof BackendRequestError && error.status === status

/** Matches the backend response for a revoked device. */
const isDisconnected = (error: unknown): boolean =>
  error instanceof BackendRequestError && error.status === 403 && error.code === 'DEVICE_DISCONNECTED'

/** A failure the next poll will likely not hit again: no connection, rate limiting, a server error, an unbound session. */
const isTransient = (error: unknown): boolean => {
  if (error instanceof BackendNetworkError) return true
  if (!(error instanceof BackendRequestError) || isDisconnected(error)) return false
  return error.status === 403 || error.status === 408 || error.status === 429 || error.status >= 500
}

/** The refusal line for an account key the shared core would not accept. */
const refusalMessage = (error: AKAnchorError | DeviceApprovalError): string =>
  `${error.message.replace(/\.?$/, '.')} Nothing was saved. Run /sync on to try again.`

/** Opens, verifies and stores the account key an approving device sealed. False when it was refused. */
const receiveEnvelope = async (context: SyncContext, envelope: FetchEnvelopeResponse, assertCurrent: () => void) => {
  try {
    await context.approval.receiveEnvelope(context.http, envelope, assertCurrent)
    return true
  } catch (error) {
    if (error instanceof DecryptionError) {
      context.io.write(`${keyUnreadableMessage}\n`)
      return false
    }
    if (!(error instanceof AKAnchorError || error instanceof DeviceApprovalError)) throw error
    context.io.write(`${refusalMessage(error)}\n`)
    return false
  }
}

/** Fetches this device's envelope and receives it. The fence is taken before the fetch, as the core requires. */
const fetchAndReceive = async (context: SyncContext): Promise<boolean> => {
  const assertCurrent = captureKeyStorageLifetime()
  return receiveEnvelope(context, await fetchMyEnvelope(context.http), assertCurrent)
}

/** What each command says when there is no usable session. */
type SessionMessages = { readonly notLoggedIn: string; readonly revoked: string }

/** Resolves the session credential for a command, or says why there is none. */
const openSession = async (
  deps: SyncDependencies,
  io: SyncIO,
  signal: AbortSignal | undefined,
  messages: SessionMessages,
): Promise<SessionCredential | null> => {
  const credential = await deps.resolveAccountCredential(deps.environment)
  if (credential === null) {
    io.write(`${messages.notLoggedIn}\n`)
    return null
  }
  if (credential.type === 'pat') {
    io.write(`${patMessage}\n`)
    return null
  }
  try {
    return await deps.ensureRegisteredSession(credential, deps.metadata, deps.fetchFn, signal)
  } catch (error) {
    if (!(error instanceof Error) || !isProviderRuntimeError(error)) throw error
    if (error.code === 'device-disconnected') {
      io.write(`${messages.revoked}\n`)
      return null
    }
    if (error.code !== 'authentication-required') throw error
    io.write(`${messages.notLoggedIn}\n`)
    return null
  }
}

/** Starts the code exchange with the approving device and waits for its answer. */
const startApproval = async (context: SyncContext, sessionId: string, reveal: string): Promise<void> => {
  const codeContext = await context.approval.getThisDeviceApprovalCodeContext(sessionId)
  await startApprovalSession(context.http, {
    sessionId,
    commitment: await createApprovalCommitment(codeContext, reveal),
  })
}

const cancelTimeoutMs = 5_000

/**
 * Ends a waiting request: the row goes back to account-only. A 409 means it already left pending.
 * Best effort: false when the server could not be told. A revocation or a dead session still surfaces.
 */
const cancelRequest = async (context: SyncContext): Promise<boolean> => {
  const { deps, session } = context
  const client = createBackendClient(
    { ...session, deviceName: deps.metadata.deviceName },
    deps.fetchFn,
    AbortSignal.timeout(cancelTimeoutMs),
  )
  try {
    await cancelPending(client)
    return true
  } catch (error) {
    if (isStatus(error, 409)) return true
    if (isDisconnected(error) || isStatus(error, 401)) throw error
    return false
  }
}

type PollState = {
  readonly sessionId: string
  readonly reveal: string
  readonly startedAt: number
  codeShown: boolean
  revealed: boolean
}

/** How a wait ends: the line to print, if any, and whether the pending request must be cancelled. */
type Ending = { readonly message: string | null; readonly cancel: boolean }

const expired: Ending = { message: expiredMessage, cancel: true }

/** The session row, or null for a protocol answer (404 no session, 409 no longer pending): the envelope poll decides. */
const readApprovalSession = async (http: BackendClient): Promise<MyApprovalSessionResponse | null> => {
  try {
    return await fetchMyApprovalSession(http)
  } catch (error) {
    if (isStatus(error, 404) || isStatus(error, 409)) return null
    throw error
  }
}

/** Sends the reveal once the code is on screen; a failed send is retried on the next poll. 409 means already sent. */
const sendReveal = async (context: SyncContext, state: PollState): Promise<void> => {
  try {
    await revealApprovalSession(context.http, { sessionId: state.sessionId, reveal: state.reveal })
  } catch (error) {
    if (!isStatus(error, 409)) throw error
  }
  state.revealed = true
}

/** Reads the approval session once, shows the code on the first challenge and reveals the nonce. */
const pollApprovalSession = async (context: SyncContext, state: PollState): Promise<Ending | null> => {
  const row = await readApprovalSession(context.http)
  if (row === null) return null
  if (row.sessionId !== state.sessionId) return { message: replacedMessage, cancel: false }
  if (row.expired) return expired
  if (!row.challenge || !row.challengerDeviceId) return null

  if (!state.codeShown) {
    const code = await deriveApprovalCode(
      await context.approval.getThisDeviceApprovalCodeContext(state.sessionId),
      row.challengerDeviceId,
      row.challenge,
      state.reveal,
    )
    // A challenge that arrives past the TTL shows no code and gets no reveal.
    if (context.deps.now() - state.startedAt >= approvalSessionTtlMs) return expired
    state.codeShown = true
    context.io.write(`Enter this code on the other device: ${code}\n`)
  }
  if (!state.revealed) await sendReveal(context, state)
  return null
}

/** This device's envelope, or the status that says there is none yet (404 pending) or never will be (422 denied). */
const readEnvelope = async (http: BackendClient): Promise<FetchEnvelopeResponse | 404 | 422> => {
  try {
    return await fetchMyEnvelope(http)
  } catch (error) {
    if (isStatus(error, 404)) return 404
    if (isStatus(error, 422)) return 422
    throw error
  }
}

/** One poll tick: the ending, or null to keep waiting. */
const pollOnce = async (context: SyncContext, state: PollState): Promise<Ending | null> => {
  if (context.deps.now() - state.startedAt >= approvalSessionTtlMs) return expired
  const sessionEnding = await pollApprovalSession(context, state)
  if (sessionEnding !== null) return sessionEnding

  // Taken before the fetch, as the core requires.
  const assertCurrent = captureKeyStorageLifetime()
  const envelope = await readEnvelope(context.http)
  if (envelope === 404) return null
  if (envelope === 422) return { message: deniedMessage, cancel: false }
  const received = await receiveEnvelope(context, envelope, assertCurrent)
  return { message: received ? approvedMessage : null, cancel: false }
}

/** Whether the server still holds an envelope for this device: false once its row was reset or denied. */
const hasEnvelope = async (http: BackendClient): Promise<boolean> => typeof (await readEnvelope(http)) === 'object'

/** Waits for the approving device. A request left unanswered is cancelled so the row does not stay pending. */
const waitForApproval = async (context: SyncContext, signal: AbortSignal | undefined): Promise<void> => {
  const { io, deps } = context
  const state: PollState = {
    sessionId: createApprovalSessionId(),
    reveal: createApprovalNonce(),
    startedAt: deps.now(),
    codeShown: false,
    revealed: false,
  }
  try {
    await startApproval(context, state.sessionId, state.reveal)
  } catch (error) {
    if (signal?.aborted) return finish(context, { message: cancelledMessage, cancel: true })
    return abandon(context, error)
  }
  const { deviceName } = deps.metadata
  io.write(
    [
      `Requesting approval for this CLI ("${deviceName}").`,
      `On a device that is already signed in, open Settings → Devices and choose Approve next to "${deviceName}".`,
      'Waiting for that device… (Ctrl+C to cancel)',
      '',
    ].join('\n'),
  )

  while (true) {
    if (signal?.aborted) return finish(context, { message: cancelledMessage, cancel: true })
    try {
      const ending = await pollOnce(context, state)
      if (ending !== null) return finish(context, ending)
    } catch (error) {
      if (signal?.aborted) continue
      if (!isTransient(error)) return abandon(context, error)
    }
    await deps.sleep(deps.pollIntervalMs, signal)
  }
}

/** A wait that hit an error nobody expects: cancel the request so the row does not stay pending, then raise it. */
const abandon = async (context: SyncContext, error: unknown): Promise<never> => {
  if (!isDisconnected(error) && !isStatus(error, 401)) await cancelRequest(context)
  throw error
}

const finish = async (context: SyncContext, ending: Ending): Promise<void> => {
  const told = ending.cancel ? await cancelRequest(context) : true
  if (ending.message !== null) context.io.write(`${ending.message}${told ? '' : notTold}\n`)
}

/** Whether the account has v2 encryption metadata. The route answers 404 before encryption is set up. */
const isEncryptionSetUp = async (http: BackendClient): Promise<boolean> => {
  try {
    return (await fetchEncryptionMetadata(http)).scheme_version === 2
  } catch (error) {
    if (isStatus(error, 404)) return false
    throw error
  }
}

/** `/sync on`: asks a trusted device to approve this CLI and stores the account key it sends. */
const enrol = async (context: SyncContext, signal: AbortSignal | undefined): Promise<void> => {
  const { io, keys, approval, http } = context
  if (!(await isEncryptionSetUp(http))) {
    io.write(`${notSetUp}\n`)
    return
  }
  if ((await keys.keys.getAK()) !== null && (await hasEnvelope(http))) {
    io.write('This CLI is already approved for encrypted sync.\n')
    return
  }

  const registration = await approval.registerThisDevice(http)
  if (registration.trusted) {
    if (await fetchAndReceive(context)) io.write(`${approvedMessage}\n`)
    return
  }
  await waitForApproval(context, signal)
}

/** `/sync status`: where this CLI stands, from local keys and the server's envelope state. */
const status = async (context: SyncContext): Promise<void> => {
  const { io, keys } = context
  if ((await keys.keys.getAK()) !== null) {
    return io.write(`${(await hasEnvelope(context.http)) ? statusMessages.approved : statusMessages.needsApproval}\n`)
  }
  if ((await keys.keys.getKeyPair()) === null) return io.write(`${statusMessages.notEnrolled}\n`)
  const assertCurrent = captureKeyStorageLifetime()
  const envelope = await readEnvelope(context.http)
  if (envelope === 404) return io.write(`${statusMessages.pending}\n`)
  if (envelope === 422) return io.write(`${statusMessages.notEnrolled}\n`)
  if (await receiveEnvelope(context, envelope, assertCurrent)) io.write(`${statusMessages.approved}\n`)
}

/** Whether the error means this CLI was revoked. A 401 counts only when the session probe names the device revoked. */
const isRevocation = async (session: SessionCredential, deps: SyncDependencies, error: unknown): Promise<boolean> =>
  isDisconnected(error) ||
  (isStatus(error, 401) && (await isDeviceRevoked(session.backendUrl, session.deviceId, deps.fetchFn)))

const syncMessages: Record<'on' | 'status', SessionMessages> = {
  on: { notLoggedIn: loginFirst, revoked: revokedMessage },
  status: { notLoggedIn: statusMessages.notLoggedIn, revoked: statusMessages.revoked },
}

/** Runs `/sync on|status`. The arguments come from the slash command, trimmed. */
export const runSyncCommand = async (
  args: string | undefined,
  io: SyncIO,
  signal?: AbortSignal,
  deps: SyncDependencies = defaultSyncDependencies(),
): Promise<CommandOutcome> => {
  const handled: CommandOutcome = { kind: 'handled' }
  if (args !== 'on' && args !== 'status') {
    io.write('Usage: /sync on|status\n')
    return handled
  }
  const messages = syncMessages[args]
  const session = await openSession(deps, io, signal, messages)
  if (session === null) return handled

  const http = createBackendClient({ ...session, deviceName: deps.metadata.deviceName }, deps.fetchFn, signal)
  const keys = createDeviceKeys()
  try {
    const userId = await getSessionUserId(http)
    const approval = keys.createApproval<BackendClient>({
      api: { registerDevice, fetchMyEnvelope, fetchWrappedKeys, fetchEncryptionMetadata },
      identity: { userId: () => userId, deviceId: () => session.deviceId, deviceName: () => deps.metadata.deviceName },
      capture: captureKeyStorageLifetime,
      codec: { dropCachedPrimary: () => {}, invalidateAdoptedKeyring: () => {}, invalidateKeyringCache: () => {} },
      onRefusal: () => {},
    })
    const context: SyncContext = { io, deps, session, http, keys, approval }
    await (args === 'on' ? enrol(context, signal) : status(context))
  } catch (error) {
    if (await isRevocation(session, deps, error)) {
      await forgetRevokedDevice(session.deviceId)
      io.write(`${messages.revoked}\n`)
      return handled
    }
    if (!isStatus(error, 401)) throw error
    io.write(`${sessionInvalidMessage}\n`)
  }
  return handled
}
