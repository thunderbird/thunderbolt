/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { KeyId } from '../../e2ee-types'
import type { KeyRequestReason, KeysSyncChannel } from '../encryption/codec'

// =============================================================================
// Key-request responder, shared by the app and the CLI.
//
// The codec's decode path posts `key-request` on a keys-sync channel when it
// cannot resolve a DEK. This responder lives where an authenticated client
// exists and answers by fetching + staging key material for the codec:
// - `unknown-key`  → stageKeyring (fetch every wrapped DEK) → post `key-staged`
// - `unwrap-failed` → refreshAK (re-fetch this device's replaced envelope,
//   unwrap the new AK, re-stage) → post `ak-refreshed` — the post-revocation
//   case: revocation rotates AK and DEK together, so the new DEK only unwraps
//   under the new AK.
//
// key_version polling: every metadata fetch (startup prime + each handled
// request) is compared against the last key_version this device applied. A
// strictly-higher version means the AK was rotated → refreshAK. An AK rotation
// with unchanged DEKs therefore costs one envelope fetch + cheap re-staging and
// never interrupts sync.
//
// Everything environment-specific is INJECTED: `stageKeyring`/`refreshAK`/
// `fetchMetadata` (the service + API layers), `getKeyVersion` (the persisted
// key_version), `isReady` (whether this device finished key setup) and the
// channel. The app binds them in `src/db/encryption/key-request-responder.ts`
// (IndexedDB, BroadcastChannel); the CLI binds them in `cli/src/sync/session.ts`
// (its key files, an in-process channel).
// =============================================================================

/** How long a failed attempt suppresses re-runs for the same key_id (loop guard). */
const defaultCooldownMs = 30_000

type ResponderAction = 'stage' | 'refresh'

export type KeyRequestResponderDeps = {
  /**
   * `stageKeyring` — fetch the full wrapped-DEK keyring and stage it
   * into IndexedDB for the worker.
   */
  stageKeyring: () => Promise<void>
  /**
   * `refreshAK` — re-fetch this device's replaced AK envelope, unwrap
   * the new AK, and re-stage the re-wrapped keyring (post-revocation path).
   */
  refreshAK: () => Promise<void>
  /**
   * Encryption-metadata fetch — read for the polled
   * `key_version` (the AK-rotation signal).
   */
  fetchMetadata: () => Promise<{ key_version: number }>
  /** The last key_version this device applied, or null before key setup. */
  getKeyVersion: () => Promise<number | null>
  /** False until this device finished key setup; the startup staging pass is skipped meanwhile. */
  isReady: () => Promise<boolean>
  /** Keys-sync channel; `null` makes the responder inert. */
  channel: KeysSyncChannel | null
  /** Clock seam (tests); defaults to Date.now. */
  now?: () => number
  cooldownMs?: number
  /** Where failures are reported; defaults to the console. */
  log?: { warn: (...args: unknown[]) => void }
}

export type KeyRequestResponder = {
  /** Settles when the startup staging pass (incl. key_version check) finished. Never rejects. */
  ready: Promise<void>
  stop: () => void
  /**
   * How many key_ids the loop guard is currently holding. Observability seam:
   * the bound on this map is a security property (key_ids are server-supplied
   * — see `pruneExpiredAttempts`) and pruning is deliberately invisible in
   * every other respect, so without this there is nothing to assert against.
   */
  trackedKeyIdCount: () => number
}

/**
 * Create (and immediately start) a key-request responder.
 */
export const createKeyRequestResponder = (deps: KeyRequestResponderDeps): KeyRequestResponder => {
  const {
    stageKeyring,
    refreshAK,
    fetchMetadata,
    getKeyVersion,
    isReady,
    channel,
    now = () => Date.now(),
    cooldownMs = defaultCooldownMs,
    log = console,
  } = deps

  let active = true
  let work: Promise<void> = Promise.resolve()
  const inflight = new Map<KeyId, Promise<void>>()
  const lastAttempts = new Map<KeyId, { action: ResponderAction; at: number }>()

  /** Serialize writers of the shared account keyring, including startup staging. */
  const enqueue = (run: () => Promise<void>): Promise<void> => {
    const pending = work.then(async () => {
      if (active) {
        await run()
      }
    })
    work = pending.catch(() => {})
    return pending
  }

  /** Compare the probe to the verified key version persisted by encryption services. */
  const isVersionBump = async (): Promise<boolean> => {
    const currentVersion = await getKeyVersion()
    const metadata = await fetchMetadata()
    return currentVersion !== null && metadata.key_version > currentVersion
  }

  const refreshAndAnnounce = async (): Promise<void> => {
    await refreshAK()
    if (active) {
      channel?.postMessage({ type: 'ak-refreshed' })
    }
  }

  /**
   * Drop attempts whose cooldown window has already elapsed. Pure memory
   * reclaim, never a refusal: `isOnCooldown` treats an entry at or past the
   * window as absent anyway, so removing it cannot change the answer for any
   * request — a legitimate user can no more be walled by this than by the
   * cooldown itself.
   *
   * It has to exist because key_ids are SERVER-SUPPLIED. `parseWireValue` now
   * keeps invented ids off this path entirely, but the grammar still admits
   * 10^15 ids, so without a sweep a malicious server (A2) could stamp rows with
   * endlessly distinct valid-looking ids and leave one permanent map entry per
   * id for the life of the page.
   */
  const pruneExpiredAttempts = (): void => {
    const cutoff = now() - cooldownMs
    for (const [keyId, attempt] of lastAttempts) {
      if (attempt.at <= cutoff) {
        lastAttempts.delete(keyId)
      }
    }
  }

  /**
   * Loop guard: if staging didn't produce the key, the codec's fail-open path
   * keeps decoding rows under it — don't re-fetch the same key_id more than once
   * per cooldown window. An `unwrap-failed` escalation may still bypass a recent
   * stage-only attempt (it upgrades the response to an AK refresh).
   */
  const isOnCooldown = (keyId: KeyId, reason: KeyRequestReason): boolean => {
    const last = lastAttempts.get(keyId)
    if (!last || now() - last.at >= cooldownMs) {
      return false
    }
    return !(reason === 'unwrap-failed' && last.action === 'stage')
  }

  const runKeyRequest = async (keyId: KeyId, reason: KeyRequestReason): Promise<void> => {
    lastAttempts.set(keyId, { action: reason === 'unwrap-failed' ? 'refresh' : 'stage', at: now() })
    const versionBumped = await isVersionBump()
    if (!active) {
      return
    }
    if (reason === 'unwrap-failed' || versionBumped) {
      lastAttempts.set(keyId, { action: 'refresh', at: now() })
      await refreshAndAnnounce()
    } else {
      await stageKeyring()
      if (active) {
        channel?.postMessage({ type: 'key-staged', keyId })
      }
    }
  }

  const handleKeyRequest = (keyId: KeyId, reason: KeyRequestReason): Promise<void> => {
    if (!active) {
      return Promise.resolve()
    }
    pruneExpiredAttempts()
    const pending = inflight.get(keyId)
    if (pending) {
      // A stage already in flight cannot satisfy a newly reported unwrap failure.
      return reason === 'unwrap-failed' ? pending.then(() => handleKeyRequest(keyId, reason)) : pending
    }
    if (isOnCooldown(keyId, reason)) {
      return Promise.resolve()
    }
    const run = enqueue(() => runKeyRequest(keyId, reason))
      .catch((err: unknown) => {
        log.warn(`[keys-sync] key-request for key_id '${keyId}' (${reason}) failed:`, err)
      })
      .finally(() => {
        inflight.delete(keyId)
      })
    inflight.set(keyId, run)
    return run
  }

  /**
   * Startup staging for an already-set-up device: load the persisted key_version
   * baseline, fetch fresh metadata, and either refresh the AK (a rotation
   * happened while this device was away) or pre-stage the keyring for the worker.
   */
  const prime = async (): Promise<void> => {
    if (!(await isReady())) {
      return
    }
    const versionBumped = await isVersionBump()
    if (!active) {
      return
    }
    if (versionBumped) {
      await refreshAndAnnounce()
    } else {
      await stageKeyring()
    }
  }

  channel?.onMessage((message) => {
    if (!active || message.type !== 'key-request') {
      return
    }
    void handleKeyRequest(message.keyId, message.reason)
  })

  const ready = enqueue(prime).catch((err: unknown) => {
    log.warn('[keys-sync] startup keyring staging failed:', err)
  })

  return {
    ready,
    stop: () => {
      active = false
    },
    trackedKeyIdCount: () => lastAttempts.size,
  }
}
