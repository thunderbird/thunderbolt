# Key Storage and New-Device Approval

The app and the CLI keep the same account keys under the same rules, and a new CLI install is approved the same way a
new app install is. This page draws the line between the code they share and the code each keeps, and states what a
storage backend must guarantee. The key hierarchy itself is in [End-to-End Encryption](e2e-encryption.md); the claims
this code defends are C2 and C10 in the [threat model](e2ee-threat-model.md), and the lock and lifetime fence below back
the multi-context rules of C13.

## Module boundary

Everything below lives in `shared/sync/`, so it follows the [`shared/sync` rules](shared-module.md#sharedsync-is-the-other-exception):
relative imports, no DOM types, no IndexedDB, `navigator`, `window`, React or PostHog.

| Module                                  | What it holds                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `crypto/keyring-anchor.ts`              | The DEK `"0"` witness: mint it from local state, check a candidate AK against it.                                   |
| `crypto/device-approval-code.ts`        | The commit-then-reveal approval code and its context.                                                               |
| `crypto/device-approval-fingerprint.ts` | The 256-bit fingerprint of a device's account/id/P-256/ML-KEM tuple.                                                |
| `crypto/canary.ts`                      | Canary key and device attestation. Still loaded lazily (`import()`), so the app's entry bundle does not grow.       |
| `keys/lifetime.ts`                      | The key-store lifetime fence: a wipe cancels every operation that started before it.                                |
| `keys/store.ts`                         | The storage contract and the lock token (below).                                                                    |
| `keys/key-storage.ts`                   | `createKeyStorage(store, locks)`: the keyring rules, written once against the contract.                             |
| `keys/new-device.ts`                    | `createNewDeviceApproval(deps)`: register, approval code and fingerprint, receive and check the AK envelope, store. |

`createKeyStorage` returns the same functions `src/crypto/key-storage.ts` exports today (`storeKeyPair`, `getKeyPair`,
`storeAK`, `stageWrappedDEKs`, `pruneStagedDEKs`, `storePrimaryKeyId`, `storeKeyringAnchor`, `clearAllKeys` and the
rest), with the same rules: the primary pointer takes mintable ids only, the ML-KEM secret is encrypted at rest and its
plaintext v1 form is migrated only under the lock, and the legacy v1 key is read and never written.

`createNewDeviceApproval` takes its collaborators as arguments, like `createKeyringCodec`:

- `keys`: the keyring above.
- `api`: `registerDevice`, `fetchMyEnvelope`, `fetchWrappedKeys` and `fetchEncryptionMetadata`, each taking the
  caller's own HTTP client as its first argument.
- `identity`: `userId()`, `deviceId()` and `deviceName()`, read at the moment of use.
- `capture()`: the caller's operation fence; it returns `assertCurrent`, which throws once the store was wiped or the
  account changed.
- `codec`: the three keyring-cache hooks (`dropCachedPrimary`, `invalidateAdoptedKeyring`, `invalidateKeyringCache`).
- `onRefusal(error)`: called once when an inbound AK is refused, before the error is rethrown. The app reports it to
  PostHog there.

Each collaborator is called at the moment of use and never copied out at construction, so a test that replaces a module
still reaches the core.

It returns the new-device steps: `registerThisDevice`, `getThisDeviceApprovalFingerprint`,
`getThisDeviceApprovalCodeContext`, `receiveEnvelope` (unwrap, check the recipient, check the AK against the anchor and
the epoch floors, store the AK and the keyring), and the refresh after a rotation on another device (`refreshAK`,
`refreshAKForRotation`, `stageKeyring`). It also returns the building blocks the app's other flows reuse
(`getOrCreateKeyPair`, `fetchKeyring`, `applyKeyring`, `publishAK`). `AKAnchorError` lives here
too. The keyring anchor is minted only from local state, never from what the server sends.

`receiveEnvelope` takes the caller's `assertCurrent` rather than capturing its own. The caller captures it before it
fetches the envelope, so a wipe during the fetch still cancels the write.

The order of writes and of the `assertCurrent()` checks inside each step is part of the contract and does not change:
the AK, its sealed epoch and the sealed pointer are written in one transaction, and the keyring is staged, pruned and
pointed only after the AK it was checked against is in force.

## The storage contract

```ts
type KeyStoreValue = CryptoKey | Uint8Array | EncryptedBytes | KeyringAnchor | string

type KeyStoreEntry = { id: string; value: KeyStoreValue }

type KeyStore = {
  /** One value per id, in order; null when absent. */
  get(ids: string[]): Promise<Array<KeyStoreValue | null>>
  /** Write every entry or none. Call assertCurrent() after the last await, before the write starts. */
  put(entries: KeyStoreEntry[], assertCurrent: () => void): Promise<void>
  /** Every entry whose id starts with `prefix`, read in one transaction. */
  list(prefix: string): Promise<KeyStoreEntry[]>
  /** Delete every id or none, with the same assertCurrent rule as put. */
  delete(ids: string[], assertCurrent: () => void): Promise<void>
  /** Remove every entry. */
  clear(): Promise<void>
}
```

Keys (`CryptoKey`) and values (everything else) are entries of the same store: `get` and `put` take both, and `list`,
`delete` and `clear` cover the rest. They share one `put` because the rules write them together: a key pair is four
entries, and an AK is written with its epoch and pointer. Separate key and value methods could not be one transaction.

The `assertCurrent` rule closes a race: a wipe that lands while the backend is opening its store must not be followed
by a write from an operation that started before it. The backend calls it at the last point where it could still
abandon the write.

## How each backend saves a `CryptoKey`

- **IndexedDB (app).** Structured clone stores the `CryptoKey` object itself. A non-extractable key stays
  non-extractable on disk and after reload, and no script can read its bytes. This is the backend
  `src/crypto/key-storage.ts` binds today: same database, store and settle points as before.
- **File (CLI).** A file holds bytes, and WebCrypto exports only extractable keys. So the CLI creates or unwraps the keys it
  keeps (the P-256 private key and the AK) as extractable, writes their algorithm, usages and bytes, and re-imports them as
  non-extractable on read. The bytes are protected by file permissions, not by the runtime. Meeting `put`'s
  all-or-nothing rule means writing the whole store to a temporary file and renaming it over the old one. Adding the
  file backend, and the switch that makes key creation extractable for it, belongs to the CLI change, not this one.

The ML-KEM secret is bytes on both backends and is always encrypted at rest under a key derived from the P-256 private
key.

## Lock semantics

```ts
type KeyStoreLocks = {
  supported: () => boolean
  request: <Result>(run: () => Promise<Result>) => Promise<Result>
}
```

`withKeyStoreLock(locks, operation)` runs `operation` under the lock and hands it a `KeyStoreLock` token. Only code
holding the token can ask for the steps that need the lock (`getKeyPair(lock)` migrates the v1 ML-KEM secret,
`clearAllKeys(lock)` wipes without asking again).

- **Exclusive across everything that opens the same store.** The app uses one origin-wide Web Lock, which covers tabs
  and workers. A CLI backend must cover every process sharing the key directory.
- **Held for the whole operation.** A key-changing flow takes the lock once, around all its reads and writes, not per
  write.
- **Not reentrant.** Asking again inside the lock waits forever. Pass the token down instead.
- **Released when its holder dies.** Web Locks release with the tab. A CLI lock must release when the process exits,
  so it cannot be a lock file that is only removed on a clean exit.
- **No lock, no writers.** When `supported()` is false the app refuses encrypted sync before any key write, and
  `clearAllKeys` still runs, without the lock, so sign-out and revocation always work.

The lock orders writers. It does not make two separate reads one snapshot; that is what `get` and `list` are for.

## What stays in the app

- The IndexedDB backend and the Web Lock (`src/crypto/key-storage.ts`, `src/crypto/key-store-lock.ts`). Both keep
  their export names, so their importers and test mocks are unchanged.
- `serializeKeyOperation`: the encrypted-sync support check, the 10-second request client, the lock around each flow.
- The session-backed `userId`, `getDeviceId`, `getDeviceDisplayName`, the PostHog report of a refused AK, and turning
  a 404 from the envelope route into "not approved yet" (`HttpError` is the app's).
- Everything that is not a new device receiving the account key: first-device setup, the approving side
  (`approveDevice`, the code and fingerprint dialogs), deny and revoke, rotation, recovery phrase, passkeys, v1
  migration, the session bind, and the full wipe with its codec reset.
