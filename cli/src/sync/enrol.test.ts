/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  approvalSessionTtlMs,
  type EncryptionMetadataResponse,
  type KeyId,
  type RegisterDeviceResponse,
} from '../../../shared/e2ee-types.ts'
import { mintCanary, signDeviceAttestation } from '../../../shared/sync/crypto/canary.ts'
import { createApprovalNonce, deriveVerifiedApprovalCode } from '../../../shared/sync/crypto/device-approval-code.ts'
import { mintKeyringAnchor } from '../../../shared/sync/crypto/keyring-anchor.ts'
import {
  generateAK,
  generateDEK,
  importMlKemPublicKey,
  importPublicKey,
  wrapAK,
  wrapDEK,
} from '../../../shared/sync/crypto/primitives.ts'
import { cliDeviceMetadata, ensureRegisteredSession } from '../auth/account-client.ts'
import { loadAuthConfig, resolveAccountCredential, storeAuthConfig } from '../auth/token-store.ts'
import { authConfigPath, databaseDir, keyStorePath, syncLockPath } from '../paths.ts'
import type { AccountFetch } from '../provider-runtime/types.ts'
import { createDeviceKeys } from './device-keys.ts'
import type { StartOutcome } from './engine.ts'
import { forgetRevokedDevice, setLiveSession } from './revocation.ts'
import { runSyncCommand, type SyncDependencies, type SyncHandle } from './enrol.ts'
import { loadSyncState, storeSyncState } from './sync-state.ts'

const backendUrl = 'https://api.test/v1'
const userId = 'user-1'
const cliDeviceId = 'cli-00000000-0000-4000-8000-000000000001'
const approverDeviceId = 'approver-device'
const bearer = 'signed.jwt'

let home: string
const previousHome = process.env.THUNDERBOLT_HOME

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'tb-sync-'))
  process.env.THUNDERBOLT_HOME = home
  await storeAuthConfig({
    version: 2,
    backendUrl,
    deviceId: cliDeviceId,
    userCacheSecret: '00'.repeat(32),
    registration: 'registered',
    bearer,
  })
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.THUNDERBOLT_HOME
  else process.env.THUNDERBOLT_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

type RegisterBody = { deviceId: string; publicKey: string; mlkemPublicKey: string; name?: string }

/** The account the approving device speaks for: an account key, DEK "0" and the canary. */
const createAccount = async () => {
  const ak = await generateAK(true)
  const dek0 = await generateDEK(true)
  return {
    ak,
    dek0,
    wrappedDek0: await wrapDEK(dek0, ak, '0'),
    canary: await mintCanary(ak, userId),
  }
}

type Account = Awaited<ReturnType<typeof createAccount>>

type FakeOptions = {
  readonly account: Account
  readonly encryptionSetUp?: boolean
  readonly registration?: RegisterDeviceResponse
  /** What the envelope seals as its primary pointer. */
  readonly sealedPrimaryKeyId?: KeyId
}

/**
 * A fake backend plus the approving device. Requests are answered from the state the test drives:
 * `challenge()` and `approve()` are the approver's two steps.
 */
const createFakeBackend = ({
  account,
  encryptionSetUp = true,
  registration,
  sealedPrimaryKeyId = '0',
}: FakeOptions) => {
  const state = {
    requests: [] as { method: string; path: string; authorization: string | null }[],
    registered: null as RegisterBody | null,
    sessionId: null as string | null,
    commitment: null as string | null,
    challenge: null as string | null,
    reveal: null as string | null,
    approverCode: null as string | null,
    envelope: 'pending' as 'pending' | 'approved' | 'denied' | 'revoked',
    cancelled: 0,
    sessionExpired: false,
    /** How get-session answers a request carrying the bearer. */
    authedSession: 'ok' as 'ok' | 'unauthorized' | 'revoked',
    /** How get-session answers the bearer-less revocation probe. */
    probe: 'not-revoked' as 'not-revoked' | 'revoked',
  }

  const anchor = () => {
    if (!state.registered) throw new Error('the CLI never registered')
    return {
      userId,
      deviceId: state.registered.deviceId,
      ecdhPublicKey: state.registered.publicKey,
      mlkemPublicKey: state.registered.mlkemPublicKey,
    }
  }

  const metadata = (): EncryptionMetadataResponse =>
    ({
      canary_iv: account.canary.canaryIv,
      canary_ctext: account.canary.canaryCtext,
      key_version: 1,
      primary_key_id: '0',
      scheme_version: 2,
    }) as EncryptionMetadataResponse

  const envelopeResponse = async (): Promise<Response> => {
    if (state.envelope === 'pending') return Response.json({}, { status: 404 })
    if (state.envelope === 'denied') return Response.json({ code: 'DEVICE_DENIED' }, { status: 422 })
    if (state.envelope === 'revoked') return Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 })
    const registered = anchor()
    return Response.json({
      trusted: true,
      wrappedCK: await wrapAK(
        account.ak,
        await importPublicKey(registered.ecdhPublicKey),
        importMlKemPublicKey(registered.mlkemPublicKey),
        sealedPrimaryKeyId,
        1,
      ),
      attestation: await signDeviceAttestation(account.canary.canaryKey, registered),
    })
  }

  const sessionResponse = (request: Request): Response => {
    if (request.headers.get('authorization') === null) {
      return state.probe === 'revoked'
        ? Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 })
        : Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 })
    }
    if (state.authedSession === 'revoked') return Response.json({ code: 'DEVICE_DISCONNECTED' }, { status: 403 })
    if (state.authedSession === 'unauthorized') return Response.json({ code: 'UNAUTHENTICATED' }, { status: 401 })
    return Response.json({ user: { id: userId } })
  }

  const route = async (request: Request, path: string): Promise<Response> => {
    const key = `${request.method} ${path}`
    switch (key) {
      case 'PUT account/devices/cli':
        return Response.json({ deviceId: request.headers.get('x-device-id'), state: 'registered' })
      case 'GET api/auth/get-session':
        return sessionResponse(request)
      case 'POST devices':
        state.registered = (await request.json()) as RegisterBody
        return Response.json(registration ?? { trusted: false, pendingSince: 'now' })
      case 'GET encryption/canary':
        return encryptionSetUp ? Response.json(metadata()) : Response.json({}, { status: 404 })
      case 'GET encryption/keys':
        return Response.json({ keys: [{ key_id: '0', wrapped_key: account.wrappedDek0 }] })
      case 'GET devices/me/envelope':
        return envelopeResponse()
      case 'POST devices/me/approval-session': {
        const body = (await request.json()) as { sessionId: string; commitment: string }
        state.sessionId = body.sessionId
        state.commitment = body.commitment
        return Response.json({})
      }
      case 'GET devices/me/approval-session':
        if (state.sessionId === null) return Response.json({}, { status: 404 })
        return Response.json({
          sessionId: state.sessionId,
          challenge: state.challenge,
          challengerDeviceId: state.challenge === null ? null : approverDeviceId,
          expired: state.sessionExpired,
        })
      case 'POST devices/me/approval-session/reveal':
        state.reveal = ((await request.json()) as { reveal: string }).reveal
        return Response.json({})
      case 'POST devices/me/cancel-pending':
        state.cancelled += 1
        return Response.json({})
      default:
        throw new Error(`unexpected request ${key}`)
    }
  }

  const fetchFn: AccountFetch = async (input, init) => {
    const request = new Request(String(input), init)
    const path = new URL(request.url).pathname.replace(/^\/v1\//, '')
    state.requests.push({ method: request.method, path, authorization: request.headers.get('authorization') })
    return route(request, path)
  }

  return {
    state,
    fetchFn,
    /** The approving device sends its challenge. */
    challenge: () => {
      state.challenge = createApprovalNonce()
    },
    /** The approving device checks the revealed nonce, derives its code, and approves. */
    approve: async () => {
      if (state.sessionId && state.commitment && state.challenge && state.reveal) {
        state.approverCode = await deriveVerifiedApprovalCode(
          anchor(),
          {
            sessionId: state.sessionId,
            commitment: state.commitment,
            challenge: state.challenge,
            reveal: state.reveal,
          },
          approverDeviceId,
        )
      }
      state.envelope = 'approved'
    },
  }
}

type Backend = ReturnType<typeof createFakeBackend>

type RunOptions = {
  /** Called on each poll sleep, 1-based. The approver acts from here. */
  readonly onSleep?: (count: number, clock: { advance: (ms: number) => void }) => Promise<void> | void
  readonly signal?: AbortSignal
  readonly environment?: Readonly<Record<string, string | undefined>>
  /** The picker's answer for a bare `/sync`. */
  readonly choice?: string | null
  readonly sync?: SyncHandle
}

const run = async (args: string | undefined, backend: Backend, options: RunOptions = {}) => {
  const written: string[] = []
  const picked: { title: string; ids: string[] }[] = []
  let sleeps = 0
  let now = 1_000_000
  const clock = {
    advance: (ms: number) => {
      now += ms
    },
  }
  const deps: SyncDependencies = {
    environment: options.environment ?? { THUNDERBOLT_HOME: home },
    fetchFn: backend.fetchFn,
    metadata: cliDeviceMetadata,
    resolveAccountCredential,
    ensureRegisteredSession,
    pollIntervalMs: 3_000,
    now: () => now,
    sleep: async () => {
      sleeps += 1
      await options.onSleep?.(sleeps, clock)
    },
  }
  const io = {
    write: (text: string) => written.push(text),
    choose: async (title: string, items: readonly { id: string }[]) => {
      picked.push({ title, ids: items.map((item) => item.id) })
      return options.choice ?? null
    },
  }
  const outcome = await runSyncCommand(args, io, options.signal, deps, options.sync)
  return { outcome, output: written.join(''), picked }
}

const keys = () => createDeviceKeys().keys

/** Approves on the second poll, after the challenge went out on the first. */
const approveAfterChallenge =
  (backend: Backend) =>
  async (count: number): Promise<void> => {
    if (count === 1) backend.challenge()
    if (count === 2) await backend.approve()
  }

describe('/sync on', () => {
  it('shows the code the approver derives, then stores the account key', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { outcome, output } = await run('on', backend, { onSleep: approveAfterChallenge(backend) })

    expect(outcome).toEqual({ kind: 'handled' })
    expect(backend.state.approverCode).toMatch(/^\d{2}$/)
    expect(output).toContain('Requesting approval for this CLI ("Thunderbolt CLI").')
    expect(output).toContain(
      'On a device that is already signed in, open Settings → Devices and choose Approve next to "Thunderbolt CLI".',
    )
    expect(output).toContain('Waiting for that device… (Ctrl+C to cancel)')
    expect(output).toContain(`Enter this code on the other device: ${backend.state.approverCode}`)
    expect(output).toContain('Approved. This CLI now holds your account key and can sync encrypted data.')
    expect(await keys().getAK()).not.toBeNull()
    expect(await keys().getAKKeyVersion()).toBe(1)
    expect(backend.state.cancelled).toBe(0)
    expect(backend.state.registered?.deviceId).toBe(cliDeviceId)
  })

  it('shows the code once however many polls follow the challenge', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      onSleep: async (count) => {
        if (count === 1) backend.challenge()
        if (count === 4) await backend.approve()
      },
    })

    expect(output.match(/Enter this code/g)).toHaveLength(1)
    expect(output).toContain('Approved.')
  })

  it('receives the key straight away when a trusted device approved this CLI while it was away', async () => {
    const backend = createFakeBackend({
      account: await createAccount(),
      registration: { trusted: true, envelope: null },
    })
    backend.state.envelope = 'approved'

    const { output } = await run('on', backend)

    expect(output).toContain('Approved.')
    expect(output).not.toContain('Requesting approval')
    expect(await keys().getAK()).not.toBeNull()
  })

  it('says so when this CLI already holds the account key', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, { onSleep: approveAfterChallenge(backend) })

    const { output } = await run('on', backend)

    expect(output).toBe('This CLI is already approved for encrypted sync.\n')
  })

  it('refuses an account key whose anchor does not match, and writes nothing', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await keys().storeKeyringAnchor(await mintKeyringAnchor(await generateDEK(true)))

    const { output } = await run('on', backend, { onSleep: approveAfterChallenge(backend) })

    expect(output).toContain(
      'Refusing the account key the server supplied (material-mismatch). This may indicate tampering.',
    )
    expect(output).toContain('Nothing was saved. Run /sync on to try again.')
    expect(output).not.toContain('Approved.')
    expect(await keys().getAK()).toBeNull()
  })

  it('refuses an account key sealed with an older primary pointer, and writes nothing', async () => {
    const backend = createFakeBackend({ account: await createAccount(), sealedPrimaryKeyId: '0' })
    await keys().storePrimaryKeyId('1')

    const { output } = await run('on', backend, { onSleep: approveAfterChallenge(backend) })

    expect(output).toContain('Refusing the account key the server supplied (stale-epoch).')
    expect(output).toContain('Nothing was saved.')
    expect(await keys().getAK()).toBeNull()
    expect(await keys().getPrimaryKeyId()).toBe('1')
  })

  it('reports a denied request without cancelling it', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      onSleep: () => {
        backend.state.envelope = 'denied'
      },
    })

    expect(output).toContain('The request was denied. Run /sync on to ask again.')
    expect(backend.state.cancelled).toBe(0)
    expect(await keys().getAK()).toBeNull()
  })

  it('cancels the pending request when the approval window runs out', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      onSleep: (_count, clock) => clock.advance(approvalSessionTtlMs),
    })

    expect(output).toContain('The approval request expired. Run /sync on to try again.')
    expect(backend.state.cancelled).toBe(1)
    expect(await keys().getAK()).toBeNull()
  })

  it('cancels the pending request when the server says the session expired', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      onSleep: () => {
        backend.state.sessionExpired = true
      },
    })

    expect(output).toContain('The approval request expired.')
    expect(backend.state.cancelled).toBe(1)
  })

  it('cancels the pending request on Ctrl+C', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const controller = new AbortController()

    const { output } = await run('on', backend, { signal: controller.signal, onSleep: () => controller.abort() })

    expect(output).toContain('Approval request cancelled.')
    expect(backend.state.cancelled).toBe(1)
  })

  it('keeps polling through a server error', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const original = backend.fetchFn
    let failures = 1
    const fetchFn: AccountFetch = async (input, init) => {
      if (String(input).endsWith('devices/me/approval-session') && init?.method === 'GET' && failures-- > 0) {
        return Response.json({}, { status: 503 })
      }
      return original(input, init)
    }

    const { output } = await run('on', { ...backend, fetchFn }, { onSleep: approveAfterChallenge(backend) })

    expect(output).toContain('Approved.')
  })

  it('retries a failed reveal on the next poll, and treats a 409 as already revealed', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const original = backend.fetchFn
    let reveals = 0
    const fetchFn: AccountFetch = async (input, init) => {
      if (!String(input).endsWith('approval-session/reveal')) return original(input, init)
      reveals += 1
      if (reveals === 1) return Response.json({}, { status: 503 })
      if (reveals === 2) return original(input, init)
      return Response.json({}, { status: 409 })
    }

    const { output } = await run('on', { ...backend, fetchFn }, { onSleep: approveAfterChallenge(backend) })

    expect(reveals).toBe(2)
    expect(backend.state.reveal).not.toBeNull()
    expect(output).toContain('Approved.')
  })

  it('still ends with the cancel message, and says so, when the server cannot be told', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const original = backend.fetchFn
    const fetchFn: AccountFetch = async (input, init) => {
      if (String(input).endsWith('cancel-pending')) throw new TypeError('offline')
      return original(input, init)
    }
    const controller = new AbortController()

    const { output } = await run(
      'on',
      { ...backend, fetchFn },
      { signal: controller.signal, onSleep: () => controller.abort() },
    )

    expect(output).toContain(
      'Approval request cancelled. (the server could not be told; the request will expire on its own)',
    )
  })

  it('cancels the pending request and raises on an answer it cannot read', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const original = backend.fetchFn
    const fetchFn: AccountFetch = async (input, init) => {
      if (String(input).endsWith('devices/me/approval-session') && init?.method === 'GET') {
        return new Response('<html>', { status: 200 })
      }
      return original(input, init)
    }

    await expect(run('on', { ...backend, fetchFn })).rejects.toThrow('MALFORMED_BODY')
    expect(backend.state.cancelled).toBe(1)
  })

  it('tells the user to set encryption up first when the account has none', async () => {
    const backend = createFakeBackend({ account: await createAccount(), encryptionSetUp: false })

    const { output } = await run('on', backend)

    expect(output).toBe(
      'Encrypted sync is not set up on this account. Turn it on in the Thunderbolt app first, then run /sync on again.\n',
    )
    expect(backend.state.registered).toBeNull()
  })

  it('asks for a login when there is none', async () => {
    await rm(authConfigPath(), { force: true })
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend)

    expect(output).toBe('Log in first: run /login.\n')
    expect(backend.state.requests).toHaveLength(0)
  })

  it('does not approve a device on a personal access token', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      environment: { THUNDERBOLT_HOME: home, THUNDERBOLT_TOKEN: 'tb_pat_example' },
    })

    expect(output).toBe('Encrypted sync needs a web login (THUNDERBOLT_TOKEN cannot approve a device). Run /login.\n')
  })

  it('prints the usage for anything but on, off or status', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    expect((await run('start', backend)).output).toBe('Usage: /sync on|off|status\n')
    expect(backend.state.requests).toHaveLength(0)
  })
})

/** A sync handle that records its calls; `start` answers with the given outcome. */
const createFakeSync = (outcome: StartOutcome = 'started') => {
  const calls: string[] = []
  const sync: SyncHandle = {
    codecHooks: { dropCachedPrimary: () => {}, invalidateAdoptedKeyring: () => {}, invalidateKeyringCache: () => {} },
    start: async (_session, id) => {
      calls.push(`start:${id}`)
      return outcome
    },
    stop: async () => {
      calls.push('stop')
    },
    status: async () => ({ state: 'connected', lockedByOtherSession: false, lastSyncedAt: null, pendingUploads: 3 }),
  }
  return { sync, calls }
}

describe('/sync picker', () => {
  it('offers on, off and status for a bare /sync and runs the choice', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const { sync, calls } = createFakeSync()

    const { output, picked } = await run(undefined, backend, { choice: 'off', sync })

    expect(picked).toEqual([{ title: 'Sync', ids: ['on', 'off', 'status'] }])
    expect(calls).toEqual(['stop'])
    expect(output).toContain('Sync is off.')
  })

  it('refuses to turn sync off while another live session holds the sync lock', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const { sync, calls } = createFakeSync()
    await storeSyncState({ enabled: true, userId })
    await mkdir(databaseDir(), { recursive: true })
    await writeFile(syncLockPath(), `${process.ppid}\n`)

    const { output } = await run('off', backend, { sync })

    expect(output).toContain(`(pid ${process.ppid}) is syncing. Quit it first, then run /sync off again.`)
    expect(calls).toEqual([])
    expect(await loadSyncState()).toEqual({ enabled: true, userId })
  })

  it('does nothing when the picker is dismissed', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run(undefined, backend, { choice: null })

    expect(output).toBe('')
    expect(backend.state.requests).toHaveLength(0)
  })

  it('does not open the picker for a typed argument', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { picked } = await run('off', backend)

    expect(picked).toEqual([])
  })
})

describe('/sync on starting the engine', () => {
  it('records that sync is on and starts it as this account', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const { sync, calls } = createFakeSync()

    const { output } = await run('on', backend, { onSleep: approveAfterChallenge(backend), sync })

    expect(calls).toEqual([`start:${userId}`])
    expect(output).toContain('Sync is on.')
    expect(await loadSyncState()).toEqual({ enabled: true, userId })
  })

  it('records and starts on the already-approved path too', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, { onSleep: approveAfterChallenge(backend) })
    await storeSyncState({ enabled: false, userId })
    const { sync, calls } = createFakeSync()

    await run('on', backend, { sync })

    expect(calls).toEqual([`start:${userId}`])
    expect(await loadSyncState()).toEqual({ enabled: true, userId })
  })

  it('says another session is syncing when the lock is held', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const { sync } = createFakeSync('locked')

    const { output } = await run('on', backend, { onSleep: approveAfterChallenge(backend), sync })

    expect(output).toContain('another Thunderbolt session on this computer is syncing')
  })

  it('refuses when the local data belongs to another account and starts nothing', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await storeSyncState({ enabled: true, userId: 'someone-else' })
    const { sync, calls } = createFakeSync()

    const { output } = await run('on', backend, { sync })

    expect(output).toContain(
      "This computer's Thunderbolt data belongs to another account. Run /logout and choose Delete data first.",
    )
    expect(calls).toEqual([])
    expect(await keys().getAK()).toBeNull()
    expect(await loadSyncState()).toEqual({ enabled: true, userId: 'someone-else' })
  })

  it('does not record sync as on when approval fails', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    const { sync, calls } = createFakeSync()

    await run('on', backend, {
      onSleep: () => {
        backend.state.envelope = 'denied'
      },
      sync,
    })

    expect(calls).toEqual([])
    expect(await loadSyncState()).toBeNull()
  })
})

describe('/sync off', () => {
  it('stops syncing and records it without needing a login', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await storeSyncState({ enabled: true, userId })
    const { sync, calls } = createFakeSync()

    const { output } = await run('off', backend, { sync })

    expect(calls).toEqual(['stop'])
    expect(await loadSyncState()).toEqual({ enabled: false, userId })
    expect(output).toContain('Sync is off.')
    expect(backend.state.requests).toHaveLength(0)
  })

  it('writes no state when sync was never on', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    await run('off', backend)

    expect(await loadSyncState()).toBeNull()
  })
})

describe('/sync status connection lines', () => {
  it('adds the connection, last sync and upload queue when sync is on', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, { onSleep: approveAfterChallenge(backend) })
    await storeSyncState({ enabled: false, userId })
    const { sync } = createFakeSync()

    const { output } = await run('status', backend, { sync })

    expect(output).toContain('Sync: approved.')
    expect(output).toContain('Syncing: off.')
    await storeSyncState({ enabled: true, userId })
    const again = (await run('status', backend, { sync })).output
    expect(again).toContain('Syncing: connected.')
    expect(again).toContain('Last synced: never')
    expect(again).toContain('Waiting to upload: 3')
  })

  it('does not turn sync on when status completes an approval', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, {
      onSleep: () => {
        throw new Error('stop')
      },
    }).catch(() => {})
    await backend.approve()
    const { sync, calls } = createFakeSync()

    const { output } = await run('status', backend, { sync })

    expect(output).toContain('Sync: approved. Run /sync on to start syncing.')
    expect(calls).toEqual([])
    expect(await loadSyncState()).toBeNull()
  })
})

describe('revocation', () => {
  it('wipes the key file and the sign-in when the poll finds this CLI revoked', async () => {
    const backend = createFakeBackend({ account: await createAccount() })

    const { output } = await run('on', backend, {
      onSleep: () => {
        backend.state.envelope = 'revoked'
      },
    })

    expect(output).toContain(
      'This CLI was removed from your Thunderbolt account. Its keys, sign-in and synced data were deleted. Run /login to sign in again.',
    )
    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
    expect(backend.state.cancelled).toBe(0)
  })

  it('wipes on a 401 when the session probe names the device revoked', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await keys().storePrimaryKeyId('0')
    backend.state.authedSession = 'unauthorized'
    backend.state.probe = 'revoked'

    // ensureRegisteredSession's own PUT still succeeds; the 401 comes from the session read.
    const { output } = await run('on', backend)

    expect(output).toContain('This CLI was removed from your Thunderbolt account.')
    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
  })

  it('stays quiet about the revocation when a live session prints it as it ends', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    setLiveSession({ stopSync: async () => {}, release: async () => {}, leave: () => {} })
    try {
      const { output } = await run('on', backend, {
        onSleep: () => {
          backend.state.envelope = 'revoked'
        },
      })

      expect(output).not.toContain('This CLI was removed')
      expect(await loadAuthConfig()).toBeNull()
    } finally {
      setLiveSession(null)
    }
  })

  it('leaves a newer login alone when a stale process wipes an older device id', async () => {
    await keys().storePrimaryKeyId('0')

    await forgetRevokedDevice('cli-00000000-0000-4000-8000-0000000000ff')

    expect(await loadAuthConfig()).not.toBeNull()
    expect(existsSync(keyStorePath())).toBe(true)
  })

  it('keeps everything on a 401 the probe does not call a revocation', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    backend.state.authedSession = 'unauthorized'

    const { output } = await run('on', backend)

    expect(output).toBe('Your Thunderbolt session is no longer valid. Run /login.\n')
    expect(await loadAuthConfig()).not.toBeNull()
  })
})

describe('/sync status', () => {
  it('reports not logged in', async () => {
    await rm(authConfigPath(), { force: true })

    const { output } = await run('status', createFakeBackend({ account: await createAccount() }))

    expect(output).toBe('Sync: not logged in. Run /login.\n')
  })

  it('reports not enrolled before the CLI asked for approval', async () => {
    const { output } = await run('status', createFakeBackend({ account: await createAccount() }))

    expect(output).toBe('Sync: not enrolled. Run /sync on to approve this CLI from a trusted device.\n')
  })

  it('reports pending while the request waits', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, {
      onSleep: () => {
        throw new Error('stop')
      },
    }).catch(() => {})

    const { output } = await run('status', backend)

    expect(output).toBe('Sync: pending approval. Run /sync on to show the approval code.\n')
  })

  it('reports approved once the CLI holds the account key', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, { onSleep: approveAfterChallenge(backend) })

    const { output } = await run('status', backend)

    expect(output).toBe('Sync: approved.\n')
  })

  it('does not report approved when the server no longer holds an envelope for this CLI', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, { onSleep: approveAfterChallenge(backend) })
    backend.state.envelope = 'denied'

    const { output } = await run('status', backend)

    expect(output).toContain('approval was reset on the server')
  })

  it('reports approved and stores the key when the approval arrived while away', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, {
      onSleep: () => {
        throw new Error('stop')
      },
    }).catch(() => {})
    await backend.approve()

    const { output } = await run('status', backend)

    expect(output).toBe('Sync: approved. Run /sync on to start syncing.\n')
    expect(await keys().getAK()).not.toBeNull()
  })

  it('reports not enrolled after a denial', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await run('on', backend, {
      onSleep: () => {
        backend.state.envelope = 'denied'
      },
    })

    const { output } = await run('status', backend)

    expect(output).toBe('Sync: not enrolled. Run /sync on to approve this CLI from a trusted device.\n')
  })

  it('reports revoked and wipes when the backend says the device was removed', async () => {
    const backend = createFakeBackend({ account: await createAccount() })
    await keys().storePrimaryKeyId('0')
    backend.state.authedSession = 'revoked'

    const { output } = await run('status', backend)

    expect(output).toBe(
      'Sync: revoked. This CLI was removed from your account and its keys were deleted. Run /login to sign in again.\n',
    )
    expect(existsSync(keyStorePath())).toBe(false)
    expect(await loadAuthConfig()).toBeNull()
  })
})
