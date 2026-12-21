/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import 'fake-indexeddb/auto'
import { describe, expect, it, mock, spyOn } from 'bun:test'
import {
  clearAllKeys,
  decrypt,
  encrypt,
  exportMlKemPublicKey,
  exportPublicKey,
  generateAK,
  generateDEK,
  generateKeyPair,
  generateMlKemKeyPair,
  getAKKeyVersion,
  getKeyVersion,
  mintDEK,
  storeAK,
  storeDEK,
  storeKeyPair,
  storeKeyVersion,
  storePrimaryKeyId,
  unwrapDEK,
  wrapAK,
  wrapDEK,
} from '@/crypto'
import { mintCanary, signDeviceAttestation } from '@shared/sync/crypto/canary'
import { getAuthToken } from '@/lib/auth-token'
import { createAuthenticatedClient, type HttpClient } from '@/lib/http'
import { clearCachedSession, setCachedSession } from '@/lib/session-cache'
import { encodeAAD, type KeyId } from '@shared/e2ee-types'

// Re-provide the real config module to override leaked mocks from other test
// files (bun's mock.module leaks across files and can replace encryptedColumnsMap).
const realConfig = await import('./config')
mock.module('@/db/encryption/config', () => ({ ...realConfig }))

const { formatWireValue, parseWireValue } = await import('@shared/sync/encryption/wire-format')
const { codec, resetCodecState, setKeysSyncChannelForTesting } = await import('./codec')
const { createKeyRequestResponder, startKeyRequestResponder } = await import('./key-request-responder')
const { checkApprovalAndUnwrap, ensureV2Encryption, refreshAK, stageKeyring } = await import('@/services/encryption')
const { fetchEncryptionMetadata } = await import('@/api/encryption')

type KeysSyncMessage = import('./codec').KeysSyncMessage
type KeysSyncChannel = import('./codec').KeysSyncChannel

const ctx = { table: 'tasks', column: 'item', rowId: 'row-1' }

const deleteDatabase = (): Promise<void> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase('thunderbolt-keys')
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })

/**
 * In-memory BroadcastChannel hub with real semantics: a message posted on one
 * port is delivered to every OTHER port (never back to the poster). The codec
 * and the responder each get their own port, exactly like two
 * `new BroadcastChannel(...)` instances.
 */
const createHub = () => {
  const posted: KeysSyncMessage[] = []
  type Port = { listeners: Array<(message: KeysSyncMessage) => void>; channel: KeysSyncChannel }
  const ports: Port[] = []
  const createPort = (): KeysSyncChannel => {
    const listeners: Port['listeners'] = []
    const channel: KeysSyncChannel = {
      postMessage: (message) => {
        posted.push(message)
        for (const port of ports) {
          if (port.channel !== channel) {
            port.listeners.forEach((listener) => listener(message))
          }
        }
      },
      onMessage: (listener) => listeners.push(listener),
    }
    ports.push({ listeners, channel })
    return channel
  }
  return { posted, createPort }
}

// setImmediate is NOT faked by the global sinon fake-timers preload, so poll on
// it to let fake-indexeddb + WebCrypto callbacks progress.
const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) {
      return
    }
    await flushAsync()
  }
  throw new Error('waitFor timed out')
}

const setupKeyring = async (keyIds: KeyId[], primary: KeyId) => {
  const ak = await generateAK()
  await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
  const deks = new Map<KeyId, { dek: CryptoKey; wrappedKey: string }>()
  for (const keyId of keyIds) {
    const minted = await mintDEK(ak, keyId)
    await storeDEK(keyId, minted.wrappedKey)
    deks.set(keyId, minted)
  }
  await storePrimaryKeyId(primary)
  return { ak, deks }
}

const encryptUnder = async (dek: CryptoKey, keyId: KeyId, plaintext: string): Promise<string> => {
  const { iv, ciphertext } = await encrypt(plaintext, dek, encodeAAD(ctx.table, ctx.column, ctx.rowId, keyId))
  return formatWireValue(keyId, iv, ciphertext)
}

type Hub = ReturnType<typeof createHub>

const setup = async (): Promise<Hub> => {
  await deleteDatabase()
  // clearAllKeys empties whichever key-storage backend is bound — the real
  // fake-indexeddb one, or the Map-backed mock leaked from services tests
  // (deleteDatabase does not clear those Maps, so stale DEKs would bleed in).
  await clearAllKeys()
  const hub = createHub()
  setKeysSyncChannelForTesting(hub.createPort())
  resetCodecState()
  hub.posted.length = 0
  return hub
}

const failIfCalled = (name: string) => async () => {
  throw new Error(`${name} must not be called`)
}

describe('prime — startup staging + key_version polling', () => {
  it('stages the keyring once on start for an already-set-up device and records key_version', async () => {
    const hub = await setup()
    await setupKeyring(['0'], '0')

    const stage = mock(async () => storeKeyVersion(3))
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 3 }),
      channel: hub.createPort(),
    })
    await responder.ready

    expect(stage).toHaveBeenCalledTimes(1)
    expect(await getKeyVersion()).toBe(3)
    expect(hub.posted).toEqual([])
    responder.stop()
  })

  it('refreshes the AK on start when the polled key_version is above the persisted baseline', async () => {
    const hub = await setup()
    await setupKeyring(['0'], '0')
    await storeKeyVersion(1)

    const refresh = mock(async () => storeKeyVersion(2))
    const responder = createKeyRequestResponder({
      stageKeyring: failIfCalled('stageKeyring'),
      refreshAK: refresh,
      fetchMetadata: async () => ({ key_version: 2 }),
      channel: hub.createPort(),
    })
    await responder.ready

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(hub.posted).toContainEqual({ type: 'ak-refreshed' })
    expect(await getKeyVersion()).toBe(2)
    responder.stop()
  })

  it('an AK rotation with unchanged DEKs does not interrupt sync — decode works with no key-request', async () => {
    const hub = await setup()
    // Old state: DEK '0' wrapped under the old AK, baseline key_version 1.
    const { ak, deks } = await setupKeyring(['0'], '0')
    await storeKeyVersion(1)
    const wireValue = await encryptUnder(deks.get('0')!.dek, '0', 'still readable')

    // Server-side AK rotation: the SAME DEK re-wrapped under a NEW AK (mirrors
    // rotateAccountKey: unwrap extractable under old AK, wrap under new), key_version 2.
    const newAK = await generateAK()
    const rewrappedDEK0 = await wrapDEK(await unwrapDEK(deks.get('0')!.wrappedKey, ak, '0', true), newAK, '0')

    const responder = createKeyRequestResponder({
      stageKeyring: failIfCalled('stageKeyring'),
      refreshAK: async () => {
        // Like the real refreshAK: store the new AK, re-stage the re-wrapped keyring.
        await storeAK(newAK, { keyVersion: null, primaryKeyId: '0' })
        await storeDEK('0', rewrappedDEK0)
      },
      fetchMetadata: async () => ({ key_version: 2 }),
      channel: hub.createPort(),
    })
    await responder.ready

    expect(await codec.decode(wireValue, ctx)).toBe('still readable')
    expect(hub.posted.filter((message) => message.type === 'key-request')).toEqual([])
    responder.stop()
  })

  it('skips priming when device setup is incomplete (no AK/DEKs)', async () => {
    const hub = await setup()
    const fetchMetadata = mock(async () => ({ key_version: 1 }))
    const responder = createKeyRequestResponder({
      stageKeyring: failIfCalled('stageKeyring'),
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata,
      channel: hub.createPort(),
    })
    await responder.ready
    expect(fetchMetadata).not.toHaveBeenCalled()
    responder.stop()
  })
})

describe('key-request handling (integration with the real codec)', () => {
  // Most of these leave the keyring incomplete (no AK staged) at responder
  // creation so `prime()` no-ops (staging on prime would pre-empt the request
  // path) — the responder answers key-requests regardless of prime by design.
  // Keyring material needed for the decode itself is staged AFTER
  // `responder.ready` resolves, once priming has already settled.

  it('unknown-key: responder stages the missing DEK, posts key-staged, and the stalled decode self-heals', async () => {
    const hub = await setup()
    // Two DEKs exist account-wide, but only '0' is staged locally — '1' "lives
    // on the server" until the responder stages it.
    const { ak, deks } = await setupKeyring(['0', '1'], '0')
    const serverSideWrapped1 = deks.get('1')!.wrappedKey
    // Drop everything again so the keyring is incomplete at responder-creation
    // time (prime no-ops) — clearAllKeys (not deleteDatabase) so the Map-backed
    // leaked mock is cleared too.
    await clearAllKeys()

    const stage = mock(async () => {
      await storeDEK('1', serverSideWrapped1)
    })
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
    })
    await responder.ready

    // Stage AK + DEK '0' now that priming has already settled (a no-op, since
    // the keyring was empty above) — '1' stays "unknown" until the responder
    // handles the request below.
    await storeAK(ak, { keyVersion: null, primaryKeyId: '0' })
    await storeDEK('0', deks.get('0')!.wrappedKey)
    await storePrimaryKeyId('0')

    const wireValue = await encryptUnder(deks.get('1')!.dek, '1', 'future value')
    const decoded = await codec.decode(wireValue, ctx)

    expect(decoded).toBe('future value')
    expect(stage).toHaveBeenCalledTimes(1)
    expect(hub.posted).toContainEqual({ type: 'key-request', keyId: '1', reason: 'unknown-key' })
    expect(hub.posted).toContainEqual({ type: 'key-staged', keyId: '1' })
    responder.stop()
  })

  it('unwrap-failed (revocation): responder refreshes the AK first, posts ak-refreshed, and the decode succeeds', async () => {
    const hub = await setup()
    // Post-revocation shape: this device will hold the OLD AK while DEK '1'
    // arrives (already staged) wrapped under the NEW AK. Mint the new DEK
    // before the responder is created (the keyring itself stays empty at
    // creation time, so `prime()` no-ops), then stage everything afterward.
    const newAK = await generateAK()
    const minted1 = await mintDEK(newAK, '1')

    const refresh = mock(async () => {
      await storeAK(newAK, { keyVersion: null, primaryKeyId: '0' })
    })
    const responder = createKeyRequestResponder({
      stageKeyring: failIfCalled('stageKeyring'),
      refreshAK: refresh,
      fetchMetadata: async () => ({ key_version: 2 }),
      channel: hub.createPort(),
    })
    await responder.ready

    await setupKeyring(['0'], '0')
    await storeDEK('1', minted1.wrappedKey)

    const wireValue = await encryptUnder(minted1.dek, '1', 'post-revocation data')
    const decoded = await codec.decode(wireValue, ctx)

    expect(decoded).toBe('post-revocation data')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(hub.posted).toContainEqual({ type: 'key-request', keyId: '1', reason: 'unwrap-failed' })
    expect(hub.posted).toContainEqual({ type: 'ak-refreshed' })
    responder.stop()
  })

  it('escalates an unknown-key request to refreshAK when the polled key_version bumped', async () => {
    const hub = await setup()
    await setupKeyring(['0'], '0')

    const stage = mock(async () => storeKeyVersion(1))
    const refresh = mock(async () => {})
    const versions = [1, 2]
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: refresh,
      fetchMetadata: async () => ({ key_version: versions.shift() ?? 2 }),
      channel: hub.createPort(),
    })
    await responder.ready
    expect(stage).toHaveBeenCalledTimes(1) // prime staged at baseline version 1

    const workerPort = hub.createPort()
    workerPort.postMessage({ type: 'key-request', keyId: '5', reason: 'unknown-key' })
    await waitFor(() => hub.posted.some((message) => message.type === 'ak-refreshed'))

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(stage).toHaveBeenCalledTimes(1) // no second staging pass
    expect(hub.posted).not.toContainEqual({ type: 'key-staged', keyId: '5' })
    responder.stop()
  })

  it('coalesces concurrent requests for the same key_id into one staging fetch', async () => {
    const hub = await setup()

    let releaseStage!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseStage = resolve
    })
    const stage = mock(async () => gate)
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
    })
    await responder.ready

    const workerPort = hub.createPort()
    workerPort.postMessage({ type: 'key-request', keyId: '7', reason: 'unknown-key' })
    workerPort.postMessage({ type: 'key-request', keyId: '7', reason: 'unknown-key' })
    await waitFor(() => stage.mock.calls.length > 0)
    for (let i = 0; i < 20; i++) {
      await flushAsync()
    }

    expect(stage).toHaveBeenCalledTimes(1)
    releaseStage()
    await waitFor(() => hub.posted.some((message) => message.type === 'key-staged'))
    expect(hub.posted.filter((message) => message.type === 'key-staged')).toHaveLength(1)
    responder.stop()
  })

  it('loop guard: does not re-run the same key_id within the cooldown when staging never produces it', async () => {
    const hub = await setup()

    let clock = 0
    const stage = mock(async () => {}) // never actually produces key '9'
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
      now: () => clock,
      cooldownMs: 30_000,
    })
    await responder.ready

    const workerPort = hub.createPort()
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unknown-key' })
    await waitFor(() => stage.mock.calls.length === 1)

    clock = 1_000
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unknown-key' })
    for (let i = 0; i < 20; i++) {
      await flushAsync()
    }
    expect(stage).toHaveBeenCalledTimes(1)

    clock = 31_000
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unknown-key' })
    await waitFor(() => stage.mock.calls.length === 2)
    responder.stop()
  })

  it('loop guard: an unwrap-failed escalation bypasses a recent stage-only attempt', async () => {
    const hub = await setup()

    let clock = 0
    const stage = mock(async () => {})
    const refresh = mock(async () => {})
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: refresh,
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
      now: () => clock,
      cooldownMs: 30_000,
    })
    await responder.ready

    const workerPort = hub.createPort()
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unknown-key' })
    await waitFor(() => hub.posted.some((message) => message.type === 'key-staged'))
    // Let the first run fully settle (key_version write + inflight cleanup) —
    // otherwise the follow-up request coalesces into it instead of escalating.
    for (let i = 0; i < 20; i++) {
      await flushAsync()
    }
    expect(stage).toHaveBeenCalledTimes(1)

    clock = 1_000
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unwrap-failed' })
    await waitFor(() => refresh.mock.calls.length === 1)

    // But a second unwrap-failed within the cooldown of the refresh is suppressed.
    clock = 2_000
    workerPort.postMessage({ type: 'key-request', keyId: '9', reason: 'unwrap-failed' })
    for (let i = 0; i < 20; i++) {
      await flushAsync()
    }
    expect(refresh).toHaveBeenCalledTimes(1)
    responder.stop()
  })
})

/**
 * key_ids are SERVER-SUPPLIED, so the loop guard's map is attacker-influenced
 * state. A malicious server (A2) stamping rows with endlessly distinct key_ids
 * must not be able to grow it without limit for the life of the page.
 */
describe('loop-guard bound', () => {
  const requestMany = async (workerPort: KeysSyncChannel, keyIds: string[], stage: ReturnType<typeof mock>) => {
    for (const keyId of keyIds) {
      const before = stage.mock.calls.length
      workerPort.postMessage({ type: 'key-request', keyId, reason: 'unknown-key' })
      await waitFor(() => stage.mock.calls.length > before)
      for (let i = 0; i < 20; i++) {
        await flushAsync()
      }
    }
  }

  it('prunes attempts once their cooldown window has elapsed, so the map does not grow unboundedly', async () => {
    const hub = await setup()

    let clock = 0
    const stage = mock(async () => {})
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
      now: () => clock,
      cooldownMs: 30_000,
    })
    await responder.ready

    const workerPort = hub.createPort()
    await requestMany(workerPort, ['1', '2', '3'], stage)
    expect(responder.trackedKeyIdCount()).toBe(3)

    // Past the cooldown those three can no longer suppress anything, so holding
    // them is pure leak. The next inbound request sweeps them.
    clock = 31_000
    await requestMany(workerPort, ['4'], stage)
    expect(responder.trackedKeyIdCount()).toBe(1)

    responder.stop()
  })

  it('never prunes an entry still inside its window — the loop guard keeps working', async () => {
    const hub = await setup()

    let clock = 0
    const stage = mock(async () => {})
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
      now: () => clock,
      cooldownMs: 30_000,
    })
    await responder.ready

    const workerPort = hub.createPort()
    await requestMany(workerPort, ['1'], stage)

    // A different key_id's request drives the sweep; '1' is 29s old, so it must
    // survive — and must still suppress its own re-request.
    clock = 29_000
    await requestMany(workerPort, ['2'], stage)
    expect(responder.trackedKeyIdCount()).toBe(2)

    workerPort.postMessage({ type: 'key-request', keyId: '1', reason: 'unknown-key' })
    for (let i = 0; i < 20; i++) {
      await flushAsync()
    }
    expect(stage).toHaveBeenCalledTimes(2) // still on cooldown — no third staging pass

    responder.stop()
  })
})

describe('startKeyRequestResponder', () => {
  it('replaces a previous instance — only the newest responder answers', async () => {
    const hub = await setup()

    const firstStage = mock(async () => {})
    startKeyRequestResponder({
      stageKeyring: firstStage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
    })

    const secondStage = mock(async () => {})
    const second = startKeyRequestResponder({
      stageKeyring: secondStage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
    })
    await second.ready

    const workerPort = hub.createPort()
    workerPort.postMessage({ type: 'key-request', keyId: '3', reason: 'unknown-key' })
    await waitFor(() => secondStage.mock.calls.length === 1)

    expect(firstStage).not.toHaveBeenCalled()
    second.stop()
  })
})

describe('shared keyring ownership', () => {
  it('keeps the verified service version when the earlier metadata probe is stale', async () => {
    const hub = await setup()
    await setupKeyring(['0'], '0')
    const responder = createKeyRequestResponder({
      stageKeyring: () => storeKeyVersion(7),
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: async () => ({ key_version: 3 }),
      channel: hub.createPort(),
    })
    await responder.ready
    expect(await getKeyVersion()).toBe(7)
    responder.stop()
  })

  it('serializes distinct key requests and preserves an unwrap escalation during staging', async () => {
    const hub = await setup()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls: string[] = []
    const stage = mock(async () => {
      calls.push('stage-start')
      entered.resolve()
      await release.promise
      calls.push('stage-end')
    })
    const refresh = mock(async () => {
      calls.push('refresh')
    })
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: refresh,
      fetchMetadata: async () => ({ key_version: 1 }),
      channel: hub.createPort(),
    })
    await responder.ready
    const worker = hub.createPort()
    worker.postMessage({ type: 'key-request', keyId: '1', reason: 'unknown-key' })
    await entered.promise
    worker.postMessage({ type: 'key-request', keyId: '2', reason: 'unknown-key' })
    worker.postMessage({ type: 'key-request', keyId: '1', reason: 'unwrap-failed' })
    expect(stage).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    release.resolve()
    await waitFor(() => refresh.mock.calls.length === 1)
    expect(calls).toEqual(['stage-start', 'stage-end', 'stage-start', 'stage-end', 'refresh'])
    expect(hub.posted).toContainEqual({ type: 'ak-refreshed' })
    responder.stop()
  })

  it('does not start staging or announce keys after stopping during a metadata request', async () => {
    const hub = await setup()
    const entered = Promise.withResolvers<void>()
    const response = Promise.withResolvers<{ key_version: number }>()
    const stage = mock(async () => {})
    const responder = createKeyRequestResponder({
      stageKeyring: stage,
      refreshAK: failIfCalled('refreshAK'),
      fetchMetadata: () => {
        entered.resolve()
        return response.promise
      },
      channel: hub.createPort(),
    })
    await responder.ready
    hub.createPort().postMessage({ type: 'key-request', keyId: '1', reason: 'unknown-key' })
    await entered.promise
    responder.stop()
    response.resolve({ key_version: 1 })
    await flushAsync()
    expect(stage).not.toHaveBeenCalled()
    expect(hub.posted.filter((message) => message.type !== 'key-request')).toEqual([])
  })
})

/**
 * The epoch replay against the production pieces a reloaded page runs: the
 * authenticated HttpClient over a real loopback socket, `ensureV2Encryption`,
 * the responder's startup staging, IndexedDB key storage and the codec.
 */
describe('epoch replay on a page load over loopback HTTP', () => {
  const userId = 'replay-user'
  const deviceId = 'replay-device'

  type ServedEpoch = {
    envelope: string
    attestation: string
    keys: Array<{ key_id: KeyId; wrapped_key: string }>
    metadata: { canary_iv: string; canary_ctext: string; key_version: number; primary_key_id: KeyId; scheme_version: 2 }
  }

  type Device = { ecdhPublicKey: CryptoKey; mlkemPublicKey: Uint8Array }

  /** What a rotating device leaves on the server for this device: envelope, keyring and metadata. */
  const mintEpoch = async (
    device: Device,
    deks: Array<[KeyId, CryptoKey]>,
    primaryKeyId: KeyId,
    keyVersion: number,
  ): Promise<ServedEpoch> => {
    const ak = await generateAK(true)
    const { canaryIv, canaryCtext, canaryKey } = await mintCanary(ak, userId)
    return {
      envelope: await wrapAK(ak, device.ecdhPublicKey, device.mlkemPublicKey, primaryKeyId, keyVersion),
      attestation: await signDeviceAttestation(canaryKey, {
        userId,
        deviceId,
        ecdhPublicKey: await exportPublicKey(device.ecdhPublicKey),
        mlkemPublicKey: exportMlKemPublicKey(device.mlkemPublicKey),
      }),
      keys: await Promise.all(
        deks.map(async ([keyId, dek]) => ({ key_id: keyId, wrapped_key: await wrapDEK(dek, ak, keyId) })),
      ),
      metadata: {
        canary_iv: canaryIv,
        canary_ctext: canaryCtext,
        key_version: keyVersion,
        primary_key_id: primaryKeyId,
        scheme_version: 2,
      },
    }
  }

  /** A backend on a real socket that serves whichever epoch the test (the attacker) picks. */
  const startBackend = async () => {
    const state: { served: ServedEpoch | null } = { served: null }
    // Happy DOM replaces the global Response, and Bun.serve only sends Bun's own.
    const BunResponse = (await Bun.fetch('data:application/json,{}')).constructor as typeof Response
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const served = state.served
        const path = new URL(request.url).pathname
        const routes: Record<string, unknown> = served
          ? {
              '/devices/me/envelope': { trusted: true, wrappedCK: served.envelope, attestation: served.attestation },
              '/encryption/keys': { keys: served.keys },
              '/encryption/canary': served.metadata,
            }
          : {}
        const body = routes[path]
        return new BunResponse(JSON.stringify(body ?? { error: `unexpected ${request.method} ${path}` }), {
          status: body ? 200 : 404,
          headers: { 'Content-Type': 'application/json' },
        })
      },
    })
    // Bun's own fetch, fed a plain copy of the request: Happy DOM's fetch cannot
    // read Bun.serve's responses, and Bun's fetch rejects Happy DOM's AbortSignal.
    const loopbackFetch = async (input: RequestInfo | URL): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input)
      return Bun.fetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: request.method === 'GET' ? undefined : await request.text(),
      })
    }
    const client = createAuthenticatedClient(`http://127.0.0.1:${server.port}`, getAuthToken, { fetch: loopbackFetch })
    return {
      client,
      serve: (epoch: ServedEpoch) => {
        state.served = epoch
      },
      stop: () => server.stop(true),
    }
  }

  /** A reload: fresh codec caches, the init-time epoch check, then the responder's startup staging. */
  const pageLoad = async (client: HttpClient): Promise<void> => {
    resetCodecState()
    await ensureV2Encryption(client).catch(() => {})
    const responder = createKeyRequestResponder({
      stageKeyring: () => stageKeyring(client),
      refreshAK: () => refreshAK(client),
      fetchMetadata: () => fetchEncryptionMetadata(client),
      channel: null,
    })
    await responder.ready
    responder.stop()
  }

  it('a replayed pre-revocation epoch cannot move a reloaded device back onto the revoked DEK', async () => {
    await setup()
    localStorage.setItem('thunderbolt_device_id', deviceId)
    localStorage.setItem('thunderbolt_auth_token', 'replay-token')
    setCachedSession({ user: { id: userId }, session: { expiresAt: new Date(Date.now() + 3_600_000) } })
    const errors: string[] = []
    const consoleError = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    })
    const consoleWarn = spyOn(console, 'warn').mockImplementation(() => {})
    const backend = await startBackend()
    try {
      const ecdh = await generateKeyPair()
      const mlkem = generateMlKemKeyPair()
      await storeKeyPair(ecdh.privateKey, ecdh.publicKey, mlkem.publicKey, mlkem.secretKey)
      const device = { ecdhPublicKey: ecdh.publicKey, mlkemPublicKey: mlkem.publicKey }

      // DEK "0" is what the revoked device keeps; the revocation mints DEK "1".
      const dek0 = await generateDEK(true)
      const dek1 = await generateDEK(true)
      const beforeRevocation = await mintEpoch(device, [['0', dek0]], '0', 1)
      const afterRevocation = await mintEpoch(
        device,
        [
          ['0', dek0],
          ['1', dek1],
        ],
        '1',
        2,
      )

      const write = async (): Promise<{ keyId: KeyId; revokedDeviceReads: boolean }> => {
        const parsed = parseWireValue(await codec.encode('a note written after the replay', ctx))!
        const revokedDeviceReads = await decrypt(
          { iv: parsed.iv, ciphertext: parsed.ciphertext },
          dek0,
          encodeAAD(ctx.table, ctx.column, ctx.rowId, parsed.keyId),
        ).then(
          () => true,
          () => false,
        )
        return { keyId: parsed.keyId, revokedDeviceReads }
      }

      backend.serve(beforeRevocation)
      expect(await checkApprovalAndUnwrap(backend.client)).toBe(true)
      expect((await write()).revokedDeviceReads).toBe(true)

      backend.serve(afterRevocation)
      await pageLoad(backend.client)
      expect(await write()).toEqual({ keyId: '1', revokedDeviceReads: false })

      const forgedNewer = { ...beforeRevocation, metadata: { ...beforeRevocation.metadata, key_version: 3 } }
      for (const replay of [beforeRevocation, forgedNewer]) {
        backend.serve(replay)
        await pageLoad(backend.client)
        expect(await write()).toEqual({ keyId: '1', revokedDeviceReads: false })
        expect(await getAKKeyVersion()).toBe(2)
      }
      expect(errors.some((line) => line.includes('refused an inbound account key (stale-epoch)'))).toBe(true)

      // A newer epoch still lands.
      const dek2 = await generateDEK(true)
      backend.serve(
        await mintEpoch(
          device,
          [
            ['0', dek0],
            ['1', dek1],
            ['2', dek2],
          ],
          '2',
          3,
        ),
      )
      await pageLoad(backend.client)
      expect(await write()).toEqual({ keyId: '2', revokedDeviceReads: false })
      expect(await getAKKeyVersion()).toBe(3)
    } finally {
      await backend.stop()
      consoleError.mockRestore()
      consoleWarn.mockRestore()
      clearCachedSession()
      localStorage.removeItem('thunderbolt_device_id')
      localStorage.removeItem('thunderbolt_auth_token')
    }
  })
})
