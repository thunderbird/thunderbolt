# End-to-End Encryption

Thunderbolt encrypts the fields covered by its sync-encryption map before upload and decrypts them locally after download. Coverage is per column; ids, timestamps and other fields outside the map remain readable. Device approval requires trusted code on both devices and a user-verified recipient fingerprint. The web-host, first-adoption and escrow limits are described below and in the threat model.

This document describes **E2EE v2** — the AK/DEK key hierarchy with hybrid post-quantum device envelopes, AAD-bound versioned ciphertext, ECDSA challenge-response device management, and the **data-preserving v1 → v2 migration** — explained from first principles, then grounded in operations, endpoints, and examples. For the sync pipeline internals, see [powersync-sync-middleware.md](powersync-sync-middleware.md); for the adversary model and security claims, see [e2ee-threat-model.md](e2ee-threat-model.md).

---

## The big idea

Thunderbolt syncs data through PowerSync and Postgres. For encrypted fields, the server receives:

- **Ciphertext** — user data, already encrypted by the device before upload.
- **Wrapped keys** — encryption keys that are themselves encrypted ("wrapped") with other keys the server doesn't have.

**E2EE is always on — there is no toggle.** There used to be a server flag (`E2EE_ENABLED`, served via `GET /v1/config`), and it was removed for a reason that sets the tone for this whole document: any switch the server controls is a switch a _malicious_ server can flip. A lying server could serve "encryption is off" and quietly collect plaintext (the red team's `config-downgrade` finding). Whether an account is encrypted is now derived from things the server can't fake:

- **Client:** local key material is the authority. `needsSyncSetupWizard()` (`src/db/encryption/config.ts`) returns `true` until an AK plus at least one wrapped DEK exist locally, and `codec.encode` fails closed whenever setup has completed or an AK is present. The server's account state is never consulted: a `GET /encryption/canary` 404 ("never enabled E2EE") is exactly what a hostile server says to hide an account that is set up, and E2EE is always on, so it opens neither the stream nor an upload.
  - **Connect gate.** `PowerSyncDatabaseImpl.connectToSyncNow` applies the connector's AK-only rule (`hasAccountKey`), not the wizard's, before it opens the stream at all, because PowerSync uploads queued writes on connect, before any UI-side check could switch sync off. The wizard's "AK plus a wrapped DEK" check would be too strict a gate: a device that kept its AK but lost its wrapped DEKs connects and restores them through the codec's key request. A key store it cannot read also refuses the connect, and the refusal leaves the saved sync preference on so the re-enrollment prompt can offer recovery. Nothing auto-disables sync for a keyless device.
  - **Credentials and upload gates.** The connector's two gates decide from local key material alone: `canDecryptAccountData` withholds sync credentials until an AK exists, and `ensureUploadEncryptionReady` defers every batch until a primary key id is stored (or, with an AK but no pointer, requests an envelope adoption and defers).
  - **What the user sees.** The sidebar and Preferences show sync as off while the AK is missing or the key store cannot be read (both read the same AK-only rule, so a device that is still connected while its DEKs are restored shows sync on). Dismissing the wizard without recovering turns the saved preference off when the device holds no AK (`declineSyncSetup`), but not when the wizard was closed after an error, and not when the key store cannot be read: neither is the user's answer.
  - **How keys that land later reconnect.** In the tab that stored them, `runEncryptionInit` calls `resumeSync` when its migration check finishes, whether it succeeded or failed, and the wizard flows reconnect through `setSyncEnabled(true)`. In every other tab the keys-sync BroadcastChannel announcement that ends each completed key store reconnects the database, re-reads the switches' key state, and completes any setup wizard still on its intro step (`useYieldToStoredKeys`, held back while that wizard's own Continue is in flight). A tab that missed the announcement, or a webview without `BroadcastChannel`, catches up when it becomes visible again.
  - **The canary probe.** On a keyless device it still runs, but only so an auth-coded rejection (expired session, revoked device) surfaces re-authentication; its `set-up` status only decides whether the unsupported-browser error is raised, and never opens a stream or an upload. It runs in two places: once per refused connect attempt for a device that is keyless at connect time (`ThunderboltConnector.surfaceKeylessAuthFailure`, started outside the sync queue and not awaited, because the request has no deadline and a stalled response would otherwise block `close()` and every later connect; a connect refused because the key store cannot be read runs no probe), and on every credentials retry of a connector whose device lost its AK while connected (`canDecryptAccountData`). It matters most in cookie mode, where `src/lib/http.ts` reports only bearer 401s; without it a keyless device would never show the sign-in prompt for a dead session.
- **Backend:** the presence of an `encryption_metadata` row (`schemeVersion === 2`) marks the account encrypted; the upload backstop rejects plaintext in mapped columns for such accounts. Devices are never auto-trusted — every device must register via `POST /devices` and complete the envelope/trust flow before `GET /powersync/token` or `PUT /powersync/upload` succeed.

> [!NOTE]
> **One accepted trade-off up front:** the local SQLite database on the user's own device stores decrypted data. Encryption protects data _in transit and on the server_, not against someone who already controls the device. This is a documented deferral in the threat model.

### Configuration & rollout

- **Compatibility shim:** `GET /v1/config` still returns a hard-coded `e2eeEnabled: true`. Pre-cutover bundles gate `encodeForUpload` on that key, and `updateConfig` replaces the whole config object — omitting it would make a stale client read `undefined`, skip encryption, and upload plaintext into an account current clients treat as encrypted (permanently, since there is no re-encryption pass). The shim is safe to delete only once `MIN_APP_VERSION` is at or above the first always-on release, which 426s every client that still reads it.
- **Rolling out always-on E2EE** to a deployment where encryption was previously optional is a **hard cutover**: raise `MIN_APP_VERSION` past the first always-on release so stranded pre-cutover clients get a 426 instead of silently uploading plaintext. Rows written as plaintext before the cutover stay plaintext **server-side** — there is no re-encryption pass — but they do not keep flowing to clients: dual-read passes through legacy `__enc:` v1 _ciphertext_ indefinitely, whereas a plaintext value in a mapped column is suppressed by the [download quarantine](#download-quarantine) on any device holding an AK. So pre-cutover plaintext becomes invisible to newly-enrolled devices rather than being read in place; recovering it needs a re-encryption migration (the `reencrypt-agents` shape).
- **Migration gate (`MIN_APP_VERSION`):** the v1 → v2 rollout is likewise a hard cutover guarded by the app-version gate (`createAppVersionMiddleware`, mounted before auth in `backend/src/index.ts`). When set, every non-exempt `/v1` request from a below-minimum client (including `GET /v1/powersync/token`) is rejected with **426 Upgrade Required** — fail-closed, so a missing `X-App-Version` is also rejected. Leaving it unset is not a neutral default: the moment one device flips an account to v2, every un-upgraded device starts failing every upload with `PLAINTEXT_UPLOAD_REJECTED` (the upload backstop in `backend/src/api/powersync.ts` rejects any mapped column whose value is not `__enc:v2:`), and the failure is **silent** — PowerSync holds the stream open and retries the batch forever, so the client keeps reporting itself as synced while nothing lands. See [powersync-account-devices.md](powersync-account-devices.md) and [Migration](#migration-v1--v2-absorb--permanent-dual-read).

#### Sealed `key_version` rollout

Clients released before this change cannot open a `0x03` envelope. Once an updated client sets up an account, rotates or migrates, those older clients can no longer adopt the account key, approve devices or recover with the phrase. Roll it out as a hard cutover, with `MIN_APP_VERSION` set to the release that seals the epoch, following the runbook below. No backend, database or sync-rule change is needed: envelopes stay opaque base64 to the server, and a `0x03` envelope stays inside the existing `wrappedCK` length limit.

Existing installations keep working. Their `0x02` envelopes still open, and a device whose AK came from one keeps adopting `0x02` rotations, unless one seals a lower primary pointer. The pointer floor protects such a device across a revocation at once; full epoch protection starts with the first versioned epoch it adopts or writes.

#### Cutover runbook

On an honest deployment, let `P` be the current `package.json` version and choose an explicit release `X` greater than `P` containing the intended client changes. The version gate applies to every non-exempt request during this cutover.

1. **Set `MIN_APP_VERSION=X` and restart the backend.** Both halves are required: `getSettings()` caches into a module-level singleton (`backend/src/config/settings.ts`), so an env-var change without a new process is a no-op, and `GET /v1/config` keeps serving the old minimum from that same cached object. Verify before continuing: `X-App-Version: P` on a non-exempt route must return 426, and `X-App-Version: X` must pass this version check.
2. **Merge.** `vite.config.ts` bakes `VITE_APP_VERSION` from `package.json`, which has not been bumped yet, so the new bundle reports `P` and is blocked by the same gate. This keeps account migration behind the gate until the intended release is built.
3. **Run the release pipeline with an explicit `version: X`.** Do not leave it on `auto`: `detectVersionType` in `scripts/create-release.ts` scans commit subjects since the last tag and a `feat` subject bumps the _minor_, producing a version that no longer matches the gate.
4. **Roll the builds out.** The rebuilt frontend reports `X` and clears the gate. The first eligible device migrates the account and shows a new recovery phrase; the user must save it because the old phrase stops working. With no eligible device left, a pending device can migrate it from the old phrase plus an emailed code. Other regular devices require verified approval, the new phrase, or a passkey enrolled for sync.

Between step 1 and the end of step 4 every client below `X` renders `UpgradeRequired` in place of the app. Nothing is destroyed: the local database is untouched, and writes already queued in `ps_crud` flush after the upgrade (anything unencrypted that slips through is rejected by the upload backstop rather than committed). But the app is unusable until each client updates, and the tail is platform-shaped — web recovers on reload, desktop through the in-app updater on the blocking screen itself, and mobile only once a store build ships. Budget the window against the slowest channel.

---

## The crypto toolbox

Every algorithm in the system does exactly one job, and the whole design is easier to follow once you know which tool does what:

| Algorithm         | Job in one sentence                                                                                                                                                                                                                                    | Used for                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AES-256-GCM**   | Encrypts data _and_ stamps it with a tamper-proof seal (the "auth tag") — change one bit of the ciphertext and decryption fails instead of returning garbage. Its AAD input (see [wire format](#the-wire-format--aad)) glues a _label_ into that seal. | User data, the canary, the ML-KEM secret at rest — _and all key wrapping inside the account_: the AK wraps each DEK with GCM, and the envelope payload is GCM-sealed. |
| **AES-KW**        | A special AES mode designed to encrypt _other keys_ ("Key Wrap") — deterministic, no IV, built-in integrity check. Its limitation: it takes no AAD, so it can't bind a label to what it wraps — exactly why Thunderbolt's key wrapping moved to GCM.   | Only legacy v1 envelopes.                                                                                                                                             |
| **ECDH P-256**    | Lets two parties who only know each other's _public_ keys agree on a shared secret nobody else can compute.                                                                                                                                            | Half of every device envelope; the escrow envelope; the bind handshake.                                                                                               |
| **ML-KEM-768**    | The same "agree on a shared secret" job, with math a quantum computer can't break.                                                                                                                                                                     | The other half of every device envelope ([details](#device-envelopes--post-quantum)) and of the escrow envelope.                                                      |
| **HKDF-SHA256**   | Stretches secret material into one or more clean, purpose-labeled keys. Fast — for input that is already strong and random.                                                                                                                            | Combining the two envelope secrets into the sealing key; deriving the signing key from the canary seed.                                                               |
| **PBKDF2-SHA512** | Also derives a key from input — but _deliberately slow_ (600,000 rounds), for input a human might type.                                                                                                                                                | Recovery phrase → recovery keypair ([recovery](#the-recovery-key-a-device-made-of-words)).                                                                            |
| **ECDSA P-256**   | Digital signatures: sign with a private key; anyone with the public key can verify, nobody can forge.                                                                                                                                                  | Signing [nonce challenges](#nonce-challenges-proving-you-hold-the-keys) and the recovery + device attestations.                                                       |
| **SHA-256**       | A one-way fingerprint — easy to compute, impossible to reverse.                                                                                                                                                                                        | The migration possession proof; key fingerprints.                                                                                                                     |

### Four concepts used everywhere

**Key derivation.** _Deriving_ a key means computing it from input with a deterministic function: same input in, exact same key out, on any device. That's the opposite of _generating_ a key, which is pure randomness. Both appear here, and the choice is always deliberate:

- **Derived** when two places must independently arrive at the same key with nothing to sync: the recovery keypair (derived from the 24 words — any device they're typed into gets the same keypair) and the signing keypair (derived from the canary seed — every current key-holder can sign).
- **Generated** (random) when the key must be _replaceable_: the AK and the DEKs are random precisely so they can be thrown away and re-minted without asking the user for a phrase.

**Salt.** A random, _non-secret_ value mixed into a derivation. It changes the output completely without needing to be hidden. Thunderbolt's `kdf_salt` is 32 random bytes stored per account, mixed into the phrase → keypair derivation. Two things it buys: two users with the same phrase would still get different keys, and an attacker can't precompute a giant "phrase → key" lookup table — the salt makes every account its own puzzle, and each guess pays the full 600,000-round PBKDF2 cost. The salt lives on the server and is handed to any device that asks; a salt's job isn't to be secret, it's to make the derivation unique to this account.

**Wrapping vs. encrypting — why WebCrypto separates them.** "Wrapping a key" is just encrypting a key instead of a document — so why does WebCrypto have separate `wrapKey`/`unwrapKey` operations next to `encrypt`/`decrypt`? Because every `CryptoKey` carries a **usage list**, enforced by the browser itself. Thunderbolt's AK is created with usages `['wrapKey', 'unwrapKey']` — _only_. Call `encrypt()` with it and the browser throws, no matter what the calling code wants. This is a real security property: even if malicious script got hold of the AK handle, it could not use the AK to encrypt or decrypt a single byte of data — the AK can only open the key box. One key, one job, enforced by the platform.

**Non-extractable keys.** In WebCrypto, code never touches raw key bytes — it holds an opaque `CryptoKey` handle while the actual bytes live inside the browser's crypto engine. A key created with `extractable: false` makes that one-way permanent: `exportKey()` throws, forever. The key can be _used_ (the browser does the math internally) but never _read_. Why it matters: a malicious script running in the page (XSS, a hostile extension) can call the same functions the app calls — but it cannot exfiltrate a non-extractable key. The AK, the DEKs, and the device's ECDH private key are all stored non-extractable in IndexedDB. The only exceptions are brief, in-memory moments where wrapping mathematically requires an extractable copy (initial setup, re-wrapping during rotation) — the extractable copy is used and dropped, and only a non-extractable re-import is ever persisted.

---

## The key hierarchy: AK and DEKs

There are two tiers of keys, and the split is the whole trick that makes rotation cheap:

|                      |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AK — Account Key** | One AES-256-GCM key per account, usable **only for wrapping** (`wrapKey`/`unwrapKey` — the usage-list enforcement above: it physically cannot encrypt data). GCM rather than AES-KW so every wrap can carry AAD: each DEK is wrapped with its own `key_id` baked into the seal (`__kw␟<key_id>`), so a wrapped key can't be served under a different label. Randomly generated, never derived — which is exactly why it can be replaced at any time.                                        |
| **DEK keyring**      | Versioned AES-256-GCM Data Encryption Keys (`key_id` `"0"`, `"1"`, …). Exactly one is the **primary** (all new writes use it). Old DEKs are **kept forever** so old data always decrypts. A migrated account also carries a read-only `"v1"` slot (see [migration](#migration-v1--v2-absorb--permanent-dual-read)). A `key_id` is an unpadded decimal counter of at most 15 digits (`keyIdPattern`) — bounded so the "next id" arithmetic stays exact, see [Minting a DEK](#minting-a-dek). |

In plain words: the DEKs are the keys that actually lock the data. The AK is the master key to the box the DEKs live in. The server stores each DEK wrapped under the AK, and stores the AK wrapped separately for every device — so it holds every key and can open none of them.

```mermaid
flowchart TD
    P["24-word phrase<br/>seed → PBKDF2-SHA512 600k + kdf_salt → keypair"]
    DA["Device A keypair<br/>ECDH P-256 + ML-KEM-768"]
    DB["Device B keypair<br/>ECDH P-256 + ML-KEM-768"]
    EP["recovery envelope<br/>(AK sealed to the phrase keys)"]
    EA["envelope A<br/>(AK sealed to A's keys)"]
    EB["envelope B<br/>(AK sealed to B's keys)"]
    AK["AK — Account Key<br/>AES-256-GCM · wrap/unwrap only · random"]
    KR["DEK keyring — AES-256-GCM<br/>key_id 0 = primary (new writes)<br/>key_id 1… retained for reads<br/>key_id v1 read-only legacy slot"]
    DATA["encrypted column data"]
    P -- opens --> EP --> AK
    DA -- opens --> EA --> AK
    DB -- opens --> EB --> AK
    AK -- "AES-GCM wrap · key_id bound as AAD" --> KR
    KR -- "AES-256-GCM + AAD" --> DATA
```

Every path to the data goes: something you hold (device keys or the phrase) → your envelope → the AK → a DEK → the data. The server stores only the envelopes, the wrapped DEKs, and ciphertext. Every device independently walks the same ladder: unwrap _its own_ envelope to get the AK, then unwrap the wrapped-DEK keyring under that AK. The recovery phrase is just one more rung on the same ladder — a "virtual device".

---

## Device envelopes & post-quantum

Each device generates two keypairs when it first registers: a classical **ECDH P-256** pair and a post-quantum **ML-KEM-768** pair. The private halves never leave the device; the public halves go to the server via `POST /v1/devices`. An **envelope** is the AK wrapped for exactly one device, using _both_ keypairs together.

**Why "post-quantum" at all?** Today's public-key crypto (ECDH, RSA) rests on math problems that are hard for normal computers but — thanks to Shor's algorithm — _easy_ for a large enough quantum computer. No such machine exists yet, but there's a real attack that starts today: **harvest now, decrypt later**. An adversary records encrypted traffic and stored envelopes now, then decrypts everything the day the machine exists. ML-KEM-768 is built on lattice problems, which no known quantum algorithm breaks — so envelopes protected by it stay sealed even in that future.

**How ML-KEM works.** ML-KEM is a **KEM** — a Key Encapsulation Mechanism. Unlike RSA, you can't encrypt a chosen message "to" a lattice public key. Instead: **encapsulate** — feed in the recipient's public key, get back a random **shared secret** plus a **ciphertext** (1088 bytes) that acts like a sealed hint. Only the holder of the matching secret key can **decapsulate** that ciphertext and recover the same shared secret. So the "ML-KEM secret key" a device keeps in IndexedDB is its decapsulation key. (Because ML-KEM secret keys are raw bytes — the noble JS library, not WebCrypto — they can't be made non-extractable like the ECDH key; instead they're encrypted at rest with an AES-GCM key derived from the device's own non-extractable ECDH keypair. Best available protection for material the platform can't hold natively.)

**The hybrid: belt and suspenders.** Wrapping the AK for a device runs _both_ mechanisms and combines them:

1. ECDH: a fresh ephemeral P-256 key agrees a 32-byte shared secret with the device's ECDH public key.
2. ML-KEM: encapsulation against the device's ML-KEM public key yields another 32-byte shared secret plus the 1088-byte ciphertext.
3. HKDF mixes _both_ secrets — with a salt binding both transcripts and the label `thunderbolt-hybrid-ak-seal-v2` — into one AES-GCM sealing key.
4. That key seals the payload: the raw AK **plus a `key_version` epoch counter and the current primary `key_id`**, together, in one GCM ciphertext:

```
[0x03][eph P-256 pubkey 65B][ML-KEM-768 ciphertext 1088B][iv 12B][AES-GCM( rawAK ‖ key_version ‖ primary key_id )]
  └ version              └ classical half           └ PQ half            └ sealed payload + tag
```

`key_version` is a 4-byte big-endian epoch counter. First-device setup and the v1 → v2 migration seal 1, and each rotation seals one more than the epoch of the rotating device's AK; on an installation from before this change, the first versioned rotation seals 1. Only that local value feeds it, never the `key_version` the server serves. It matches the server column only on accounts created by first-device setup with this release; on migrated and older accounts the two diverge. Envelopes written before it was sealed use version `0x02`, with the payload `rawAK ‖ primary key_id`. Clients still open them and an approval rewrap keeps their layout, but nothing writes new ones.

(Base64 on the wire. Same combiner pattern as Signal's PQXDH. Implemented in `src/crypto/primitives.ts`.)

Because the sealing key needs _both_ shared secrets, an attacker must break _both_ ECDH _and_ ML-KEM to open an envelope. If one falls — a quantum computer breaks ECDH, or a flaw is found in the young lattice math — the other still holds.

> [!IMPORTANT]
> **Why the primary `key_id` and `key_version` ride inside the seal:** "which DEK is primary" is a pointer the client would otherwise have to take on the server's word — and a lying server could serve an _older_ pointer to roll a device back onto a retired key. Sealing the pointer next to the AK means the GCM tag covers the pair _(AK, primary)_ jointly: whoever wrote the envelope (always a device that held the cleartext AK) vouched for that pointer, and a server that never holds a cleartext AK cannot re-pair the account's real AK with a pointer of its choosing — any byte it flips breaks the tag. This is also exactly why the seal is GCM and not AES-KW: KW wraps bare key material and takes no extra data, so a pointer appended outside it would have been malleable. The epoch is sealed for the same reason: a server can replay an older envelope together with that epoch's keyring and metadata, and every piece is authentic. The sealed `key_version` is the one value in that set the device can compare with the epoch of the AK it already holds (see [Adopting an AK from the server](#adopting-an-ak-from-the-server)). The old `0x01` AES-KW envelope format is still _read_ — but only to absorb the legacy CK during [v1 → v2 migration](#migration-v1--v2-absorb--permanent-dual-read).

> [!NOTE]
> **Naming debt in the code:** the envelope column and request field are still called `wrapped_ck` / `wrappedCK` — in v1 it carried a "Content Key". In v2 it carries the AK. The name was kept to avoid breaking the wire format; only the meaning changed.

---

## The wire format & AAD

Encrypted values are stored as plain strings inside normal database columns, marked by a prefix. A v2 value:

```
__enc : v2 : <key_id> : <iv base64> : <ciphertext base64>
  └ sentinel  └ format   └ which DEK  └ 12 B      └ AES-GCM output + auth tag
```

Segment by segment:

- **`__enc:`** — a sentinel so the codec can tell encrypted values from plain ones at a glance. Detection only; never trusted beyond parsing.
- **`v2` (format version)** — says _which recipe_ produced this value, so the decoder knows how to read the rest. It's the dispatch switch: values without it are legacy v1 and take the v1 path. This little segment is also the door to [future algorithm changes](#what-lets-us-change-algorithms-later).
- **`key_id`** — names the DEK that encrypted this value. This is what makes DEK rotation free: every value permanently remembers its own key, so any device can pick the right DEK out of the keyring at read time, no matter how many times the primary changed since. The parser validates it against the complete legitimate set (`isWireKeyId`: mintable ids plus the reserved `"v1"` slot) — every path that creates a key_id enforces that grammar, so a label outside it is server-invented by construction and dies at parse, instead of driving key-request traffic for a key that can't exist. A rejected value stays opaque: it still carries the `__enc:` prefix, so it can never be mistaken for plaintext.
- **`iv` (initialization vector)** — 12 fresh random bytes chosen for _every single encryption_: the "starter" that makes AES-GCM produce a completely different ciphertext even when the same text is encrypted twice — without it, an observer could spot repeated values. The IV is not secret; it just has to be unique, which is why it's stored right next to the ciphertext.
- **`ciphertext`** — the encrypted bytes plus GCM's 16-byte auth tag (the tamper seal).

### AAD: gluing ciphertext to its cell

Every v2 encrypt and decrypt also binds **AAD** (Additional Authenticated Data):

```
AAD = table ␟ column ␟ row_id ␟ key_id     (␟ = U+001F unit separator)
```

The part that surprises people: **the AAD is never stored anywhere.** It isn't a secret and it isn't a derivation — it's simply _rebuilt from context, at runtime, on both sides_. When the upload encoder encrypts `chat_threads.title` for row `abc-123`, it knows all four facts from the write it's performing, so it assembles the AAD bytes and hands them to AES-GCM. GCM doesn't encrypt them — it folds them into the auth tag. Later, when the sync decoder receives a value destined for `chat_threads.title` of row `abc-123`, it knows the same four facts from _where the value is going_, rebuilds the identical bytes, and hands them to decrypt. If — and only if — both sides assembled the same bytes, the seal verifies.

Now imagine a malicious server swaps the ciphertexts of two rows. The bytes are perfectly valid ciphertext — but the decoder, decrypting "row B's title," rebuilds AAD with `row_id = B`, while the seal was made with `row_id = A`. Mismatch → decryption fails. The ciphertext is effectively glued to its exact cell: no moving between rows, columns, tables, or accounts, ever. Both sides build AAD through one shared helper (`encodeAAD` in `shared/e2ee-types.ts`), so they can never drift apart.

### Legacy v1 values

```
__enc:<iv-base64>:<ciphertext-base64>      no version, no key_id, no AAD
```

Rows written before the v2 migration keep this shape _forever_ — decrypted in place through the read-only `"v1"` keyring slot, never rewritten in bulk. The codec is **dual-read, write-v2**: it reads both formats but only ever writes v2. `encode()` always encrypts (no `__enc:`-prefixed idempotency bypass); `isV2EncryptedValue` in `src/db/encryption/wire-format.ts` is the single classifier (a v1 IV is 16 base64 characters, so its second segment can never read as `v2` — no ambiguity).

### What gets encrypted

The single source of truth is `encryptedColumnsMap` in `shared/e2ee-types.ts`: user-authored content columns across `settings`, `chat_threads`, `chat_messages`, `tasks`, `models`, `prompts`, `triggers`, `model_profiles`, `devices`, `skills`, `projects`, and `agents`. It's shared with the backend on purpose: the frontend uses it to decide what to encrypt on upload, and the backend uses it to _reject plaintext_ arriving in those columns for a v2 account. Adding a column to the map automatically enables download decryption, upload encryption, and server-side plaintext rejection — and the download side enforces it too (the [quarantine](#download-quarantine)). See [Adding a new encrypted column](#adding-a-new-encrypted-column).

---

## What lets us change algorithms later

Several small, deliberate design choices mean a future move to a new cipher or KEM never needs a big-bang re-encryption. Each is a _version label on a boundary_:

**1. The wire version segment.** The decoder dispatches on the segment after `__enc:`. Shipping a `v3` format with a different algorithm is just a new branch in the codec; every stored `v2` and `v1` value keeps decoding exactly as before, because each value carries its own recipe label.

**2. The key_id on every value.** New writes can move to a new key — and a new algorithm — _instantly_: mint a new keyring entry and flip the primary. Old data keeps its old key and old format, readable forever.

### Which key is primary

The pointer is one column, `primary_key_id` on `encryption_metadata`: written as `"0"` at first-device setup, changed only by the optional `newPrimaryKey` field on `POST /encryption/rotate` (there is deliberately no standalone "add a key" endpoint — see [Minting a DEK](#minting-a-dek)). But unlike every wrapped key, a pointer can't prove itself by unwrapping — it has to be believed. Three layers keep a served pointer honest:

- **Grammar.** Only a _mintable_ id (unpadded decimal, ≤ 15 digits) is ever accepted as primary — checked when staging (`applyKeyring` skips a non-mintable pointer and keeps the one in force), when persisting (`storePrimaryKeyId` refuses), and again in the encoder (`codec.encode` fails closed). The read-only `"v1"` slot sits outside the grammar on purpose (`isMintableKeyId(legacyKeyId) === false`): it's the legacy key that old phrases and retired devices can still open, so a pointer steering new writes onto it is refused three times over. The encoder check is not redundant — the pointer lives in IndexedDB, so without it a single write from an in-origin script would steer every future write for the life of the device.
- **Label glued to material.** Each DEK is wrapped with its own `key_id` as AAD (`dekWrapAAD` in `shared/e2ee-types.ts`), and `unwrapDEK` builds the AAD from the key_id the client is resolving — never from a separately server-supplied field. A server re-serving the `"v1"` blob under an innocent-looking mintable label like `"1"` gets a pointer that parses — but the relabelled blob fails its auth tag and never unwraps, so the encoder fails closed and the upload retries, rather than sealing anything under the legacy CK.
- **Freshness sealed into the envelope.** A grammar-valid, honestly-labelled pointer could still be an _old_ one — a rollback onto a retired key. That's why the envelope carries the pointer inside its GCM seal: when a device adopts an AK, the pointer it trusts is the one the envelope's writer — a real keyholder — sealed in, not whatever column the server serves today. The writer also seals the epoch, so a whole older envelope, pointer included, is refused once the device holds a newer one.

**3. The envelope version byte.** The first byte of every envelope is a recipe number. The original envelopes were recipe `0x01` (AES-KW payload, no pointer); when the sealed-pointer format shipped, new envelopes became recipe `0x02`, and sealing the epoch made them `0x03`. The parser simply dispatches on the byte: says 1 → old recipe (still used to absorb the legacy CK during migration), says 2 → AK and pointer, says 3 → AK, epoch and pointer. Without that byte, a parser would have to _guess_ how to slice the blob — with it, old and new envelopes coexist safely, and the next format change is just `0x04`.

**4. Versioned HKDF info strings.** HKDF takes a purpose label (the "info" string), mixed into the math — so _the same secret with a different label produces a completely unrelated key_. Every derivation has its own versioned label, and note how the envelope's format bump brought a new label with it, exactly as designed:

```
thunderbolt-hybrid-ak-seal-v2     → device envelope sealing key (0x02 and 0x03)
thunderbolt-hybrid-ck-wrap-v1     → legacy 0x01 envelope wrapping key
thunderbolt-mlkem-at-rest-v1      → ML-KEM secret's at-rest key
thunderbolt-org-escrow-ak-seal-v2 → org escrow envelope sealing key (0x02)
thunderbolt-signing-v1            → canary seed → ECDSA signing key
```

The `0x03` bump changed the payload layout and kept the derivation and the algorithm, so it kept the `0x02` label. The version byte is the seal's AAD, so neither layout opens as the other.

Two guarantees fall out. _Separation:_ even if two derivations consumed the same input secret, their different labels make the outputs unrelated — a key from one context can never be replayed into another. _Agility:_ a recipe change that alters the derivation or the algorithm ships with a new label, so new derivations can't collide with or be confused for old ones. A layout-only change such as `0x03` keeps the label, because the version byte is the AAD.

**5. The migration precedent.** The v1 → v2 "absorb + permanent dual-read" migration is the proven template: absorb the old key into a read-only keyring slot, write only the new format, never bulk-rewrite. The same play works for v2 → v3.

---

## The canary & the signing key

The name comes from the canary in a coal mine: a small, cheap thing you check _first_, before trusting the environment. Thunderbolt's canary is a random 32-byte seed, sealed **directly under the AK** (AES-GCM, with a fixed AAD of `canaryAAD(userId, "__ak")` — a synthetic cell built with the same `encodeAAD` helper as data) and stored on the server (`canary_iv` + `canary_ctext` on `encryption_metadata`).

How a device opens it:

1. Unwrap its own envelope → the AK.
2. Unwrap `canary_ctext` under the AK with the fixed AAD. There is no "known prefix" to compare — **succeeding is itself the verification**: the GCM tag plus AAD prove the blob was minted for _this account's current AK_. Wrong keys, another account's canary, or a stale epoch all fail loudly, without touching a byte of real data.
3. The seed never surfaces: it unwraps into a **non-extractable handle** — the signing keypair is derived _through_ it (HKDF, label `thunderbolt-signing-v1`, then noble's bias-free scalar reduction; see `src/crypto/canary.ts`), so even the code doing the signing can't read the seed bytes.

Its two jobs:

- **Key verification.** At unlock, and during recovery, the canary answers "do my keys actually fit this account, right now?" before any real decryption is attempted. Recovery uses it to reject a wrong phrase or a recovery slot that no longer matches the live epoch.
- **Identity.** The seed deterministically derives an **ECDSA P-256 signing keypair** (same seed in → same keypair out, on every device). The server stores only the public half (`signing_public_key`). This signing key answers the [nonce challenges](#nonce-challenges-proving-you-hold-the-keys), and it also signs the [recovery attestation](#verifying-the-recovery-anchor) and the per-device [attestations](#verifying-the-device-list-device-attestations) — so being able to sign _literally means_ "I opened my envelope, hold the current AK, and opened the current canary." Only current key-holders can do that.

**Does the canary rotate?** Yes — with every AK rotation, phrase change, and the v1→v2 migration: a fresh seed, and therefore a fresh signing keypair. And the anchor matters as much as the rotation. The canary used to be encrypted under DEK `"0"` — but DEK `"0"` is retained _forever_ and a revoked device keeps its copy, so a revoked device could keep deriving the _current_ signing identity just by re-fetching the canary. Sealing the canary under the **AK** closed that: the AK is replaced on every rotation and the new one is never delivered to a revoked device, so the new canary is unreadable to it — its signing power dies with the revocation, cryptographically. A **DEK rotation doesn't touch the canary**: the AK didn't change, so challenge proofs keep working no matter where the primary pointer moves.

(The **v1 canary** — a known-prefix value encrypted under the legacy CK with no AAD — is retained untouched, together with `canary_secret_hash`, solely as the [migration possession proof](#migration-v1--v2-absorb--permanent-dual-read); `recoverCanarySecretV1` is its only reader.)

---

## Nonce challenges: proving you hold the keys

**Why sessions aren't enough.** A session token proves that _someone logged in at some point_. Tokens get stolen — malware, a leaked backup, an XSS payload exfiltrating storage. The threat model calls this adversary A5: a **stolen live session** — a valid auth token, but _none_ of the keys. That attacker can call every API endpoint. Now look at what the key-management endpoints can do: revoke devices, deny a pending device, rotate keys. A token-only attacker abusing those could lock the user out of their own account or sabotage the keyring — even without ever reading data. So for every operation that changes _who has access to keys_, "logged in" is not enough. The server demands a second, cryptographic proof: **show me you hold the account's key material, right now, for this specific action.**

**How the client proves it.** Only a device that can walk envelope → AK → canary can reach the canary seed, and from that seed it derives the account's ECDSA signing key — the same keypair on every key-holding device, with only the public half on the server. So the proof is a signature:

```mermaid
sequenceDiagram
    participant D as Trusted device
    participant S as Server
    D->>S: GET /encryption/challenge?operation=approve
    S->>S: store nonce bound to (user, operation, device) · 5 min TTL
    S-->>D: { nonce, expires_at }
    D->>D: unwrap canary under the AK → derive ECDSA signing key
    D->>D: sign( nonce ␟ operation ␟ deviceId )
    D->>S: protected request + proof { signature, nonce, op, deviceId }
    S->>S: consume nonce — single-use, atomic
    S->>S: check bindings: user · op · device
    S->>S: verify signature vs signing_public_key
    S-->>D: 200 OK (or 403 — nonce burned)
```

1. The client asks for a challenge. The server mints a random **nonce** ("number used once"), stores it bound to **(user, operation, device)** with a ~5-minute expiry (`challengeNonceTtlMs`), and returns it. The nonce is a fresh random ticket — worthless by itself.
2. The client rebuilds its signing key by walking the ladder. A stolen session _stops here_: no envelope it can open → no AK → no canary seed → no signing key. That's the whole defense in one sentence.
3. The client signs the exact byte string `nonce ␟ operation ␟ deviceId` (shared encoder `encodeChallengePayload`) and attaches the proof to the protected request.
4. The server **consumes the nonce first** (one atomic update — replay or expiry rejects; a failed attempt burns the nonce), checks that the nonce's stored bindings match both the proof and what this route expects, and verifies the signature against `signing_public_key`. Any mismatch fails closed.

In plain words: the server hands you a one-time ticket and says "sign this exact ticket, for this exact action, from this exact device."

| Property                             | Attack it stops                                                                                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Signed with the derived key**      | The headline: a stolen session (token, no keys) can fetch nonces all day and never produce one valid signature.                                          |
| **Single-use** (consumed atomically) | Replay: capturing a valid proof off the wire and submitting it again.                                                                                    |
| **Expiring** (~5 min)                | Stockpiling nonces to use long after they were issued.                                                                                                   |
| **Bound to the operation**           | Cross-operation confusion: a signature made to _approve_ a device being replayed to _revoke_ one.                                                        |
| **Bound to the device**              | Cross-device replay — the ticket names the device it was issued to. (And "which device is asking" is itself authenticated by the session binding, next.) |

The valid operations are `approve`, `deny`, `revoke`, `rotate`, `recover`, and `upgrade`:

| Endpoint                                                                                                              | Operation          | What it protects                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /devices/:id/envelope`                                                                                          | `approve`          | Approving a new device / self-recovery envelope. (First-device bootstrap is the one exception — no keys exist yet, so the route requires the full atomic setup payload instead.)                                 |
| `POST /devices/:id/deny`                                                                                              | `deny`             | Rejecting a pending device.                                                                                                                                                                                      |
| `POST /devices/me/approval-session` · `GET /devices/me/approval-session` · `POST /devices/me/approval-session/reveal` | pending device     | Approval code, new-device side: commit (re-posting the same session is a no-op), poll for the challenge, reveal once after it. Defined in `backend/src/api/device-approval-sessions.ts`.                         |
| `GET /devices/:id/approval-session` · `POST /devices/:id/approval-session/challenge`                                  | trusted app device | Approval code, trusted side: read the commitment, send the challenge (first one wins, 409 after), poll for the reveal.                                                                                           |
| `POST /account/devices/:id/revoke`                                                                                    | `revoke`           | Kicking a device off the account.                                                                                                                                                                                |
| `POST /encryption/rotate`                                                                                             | `rotate`           | Replacing the AK (and everything anchored to it), optionally minting the new primary DEK in the same transaction.                                                                                                |
| `POST /devices/:id/node-id`                                                                                           | `approve`          | Attesting another device's P2P identity.                                                                                                                                                                         |
| `POST /encryption/upgrade`                                                                                            | `upgrade` \*       | * Special case: pre-migration accounts have no signing key yet, so the nonce is consumed for *replay protection only\*, and the real gate is the CK-possession proof (plus a step-up code for a pending caller). |

> [!NOTE]
> A deliberate asymmetry: a _pending_ (not yet trusted) device may fetch challenges and wrapped keys. That's safe — nonces are unsignable without the signing key, and wrapped DEKs are sealed under an AK it doesn't have. Nothing is leaked and nothing is authorized; **the signature is the gate, not the trusted flag**. There is exactly one legitimate way a pending device _does_ hold keys: [recovery](#the-recovery-key-a-device-made-of-words), where the 24-word phrase — not another device's approval — supplied the AK. (On a scheme-1 account the v1 phrase supplies the CK instead, and the pending device mints the AK itself while [migrating](#migration-v1--v2-absorb--permanent-dual-read).) The endpoints allow pending devices to fetch keys and challenges precisely so that flow can exist.

### Device–session binding

There's a subtle gap in everything above: every request carries an `X-Device-ID` header, but a header is _client-set_ — on its own it's a claim, not an identity (and this was once exactly the hole: any authenticated session on the account could _name_ any device on that account and inherit its standing — including a revoked device with a surviving re-authenticated session naming a trusted sibling to keep rotating keys _after_ its own revocation). And no account-wide secret can fix it, because a revoked device still remembers account keys it once held — the signing key proves _account_-key possession, never _device_ identity.

So the server trusts only one thing: `session.deviceId` — a link between the auth session and one device, written at first registration and otherwise only by a **bind handshake** that uses the one secret that is genuinely per-device: the device's ECDH private key (whose public half the server already stores):

```mermaid
sequenceDiagram
    participant D as Device
    participant S as Server
    D->>D: has a session token + device keypair
    D->>S: GET /devices/me/bind-challenge
    S->>S: mint single-use nonce (op bind) · seal it to the device's ECDH public key
    S-->>D: sealed nonce — unreadable without the device's private key
    D->>D: open the seal with the ECDH private key → nonce
    D->>S: POST /devices/me/bind { nonce }
    S->>S: consume nonce · link session → device
    S-->>D: bound — session.deviceId is now the authority
    Note over D,S: from here, X-Device-ID must MATCH session.deviceId —<br/>the header is a label, the binding is the identity
```

Asking for a bind challenge is harmless — anyone may name any device and learns nothing, because the reply is unreadable without that device's private key (ECDH-P256 ephemeral → HKDF-SHA256 → AES-GCM, `backend/src/lib/device-bind.ts`). Once bound, **every key- and device-touching route checks that `X-Device-ID` matches `session.deviceId`** and fails closed if the session is bound to nothing; the mismatch is checked _before_ the device lookup, so a session cannot probe which device ids exist on its own account.

Implementation notes that matter:

- `bind` is deliberately **not** a member of `challengeOperations`: that list gates `GET /encryption/challenge`, which returns nonces in cleartext, and types `ChallengeProof`. Keeping them disjoint means a bind nonce can never be minted in the clear nor replayed as a signature proof. The handshake is ECDH-only by design — the sealed value is an ephemeral liveness nonce, not stored ciphertext, so a hybrid KEM would buy nothing, and v1-era devices (no ML-KEM key) would be permanently unbindable.
- Three client triggers, all calling the idempotent `ensureSessionBound` (deduped per bearer token, and concurrent callers share one handshake): app init runs it before `startKeyRequestResponder`, so a keyring fetch cannot 403 into a fail-closed codec; `useDeviceSessionBinding` re-runs it whenever the session id changes, which covers re-authentication (that flow never reloads the page); and passkey enrollment awaits it before its rotation, since enrolling can follow a re-authentication straight away.
- `POST /devices` no longer links a session for an already-trusted device — that branch took an unverified client-supplied id, so linking there was a rebind bypass. It still links at **first registration**, where the device is created as pending and the link grants nothing.
- **The sync routes are pinned too.** `GET /powersync/token` and `PUT /powersync/upload` resolve their device the same way. They answer with a distinct `DEVICE_NOT_BOUND` code, deliberately absent from `getCredentialsInvalidReason`: the client logs it quietly, defers sync, and retries once `ensureSessionBound` completes — it must never be mistaken for a revocation, which would trigger a full local reset. The converse also holds: a _revoked_ device is the one caller that can never rebind, so the bind routes answer it with the distinct `DEVICE_DISCONNECTED` code (the same code the sync path uses for the same fact) and the client hands off to the revocation flow instead of deferring on "Connecting…" forever.
- The cost to weigh: a headless client that syncs but holds no device keypair (a server-side integration, an API-key job) cannot bind, and so cannot sync — a deliberate constraint; enrolling as a device with its own keypair is the supported path. A keyless device (a bridge, a v1 device that never published hybrid keys) cannot bind at all, which is safe because nothing keyless reaches a caller-resolving route; an API-key/PAT session can never drive a key operation.

---

## Rotation without re-encrypting anything

Both rotations touch **zero data rows**. This falls straight out of the two-tier design: data is encrypted only by DEKs, and the AK only wraps DEKs — so replacing the AK re-wraps a handful of small blobs, and replacing the primary DEK just changes which key _future_ writes use.

### AK rotation — re-wrap the keyring, not the data

```mermaid
sequenceDiagram
    participant T as Trusted device
    participant S as Server
    T->>S: GET /encryption/challenge?operation=rotate
    S-->>T: nonce
    T->>T: sign proof with the OLD signing key (server still trusts it)
    T->>S: GET keyring + envelope-targets + metadata
    S-->>T: wrapped DEKs · device pubkeys + attestations · recovery pubkeys + attestation
    T->>T: verify the recovery attestation AND every device attestation (fail closed)
    T->>T: generate fresh random AK
    T->>T: re-wrap EVERY DEK, unwrap under old AK → wrap under new
    T->>T: revocation? also mint the new primary DEK under the NEW AK
    T->>T: seal new canary under the NEW AK → NEW signing key → re-sign all attestations
    T->>T: wrap new AK (+ sealed epoch and pointer) per device + recovery slot (+ escrow pin)
    T->>S: POST /encryption/rotate — one atomic payload
    S->>S: validate full coverage · swap all in one tx · key_version++
    S-->>T: { key_version }
    Note over T,S: data rows untouched — 0 re-encrypted
```

Five details worth pausing on:

- **The proof comes first**, signed with the _old_ signing key — the server only stops trusting it when the transaction commits.
- **Full coverage is enforced.** The server rejects the payload unless _every_ existing `key_id` (including `"v1"`) is re-wrapped and _exactly_ the set of envelope-capable devices gets a new envelope. A missed key would be stranded under the discarded AK forever; an extra envelope would hand the new AK to a device that shouldn't have it. The device list comes from `GET /encryption/envelope-targets` — the server's own list, served from the same predicate the validator uses, so client and validator can never disagree. (A row that _already_ won't unwrap is passed through with its original wrapping instead of aborting — one poisoned row must never be able to block a revocation. The exception is DEK `"0"` failing, which can only mean this device's own AK is stale: refresh and retry. On a staleness rejection — 400 from the coverage assertions, 409 from a minted `key_id` that already exists, the only two statuses the route answers for staleness — the client refreshes its AK and throws a retryable `RotationStaleError`. The set is deliberately exact rather than "any 4xx": a 401, 426 or 429 is not evidence that anyone rotated, and treating it as such would run a server-driven key fetch inside the emergency cut and then tell the user to retry something that will fail the same way.)
- **The recipient list is authenticated.** "The server's own list" settles _coverage_, not _membership_ — so before anything is wrapped, every served device must carry an attestation that verifies under the _old_ epoch's canary-derived key. That is what stops the list from containing a recipient the account never approved; see [Verifying the device list](#verifying-the-device-list-device-attestations).
- **The recovery slot is verified, then re-anchored.** The new AK is wrapped to the _stored_ recovery public keys (no phrase needed — wrapping only needs public halves) — but only after the device checks the **recovery attestation** over those keys, and it signs a fresh attestation with the new canary seed. See [Verifying the recovery anchor](#verifying-the-recovery-anchor).
- **The DEK mint can ride along.** When the rotation is part of a revocation, the same request also carries `newPrimaryKey` — a freshly minted DEK, already wrapped under the _new_ AK — and the server installs it as the primary in the same transaction.

### Verifying the device list (device attestations)

The rotation above has the same hidden edge [the recovery slot had](#verifying-the-recovery-anchor): **the recipient list comes from the server**, and an AK envelope is _anonymous_ — wrapping needs only public keys, which the server stores. So a row the server quietly wrote into `devices` with keys _it_ controls would be wrapped for by the next rotation like any legitimate device, and the server would unwrap the account key — and with it the whole keyring, `"v1"` slot included. The fix is the exact shape the recovery anchor uses, applied to the recipient type that never had it:

1. **Every write signs.** Every path that writes a device envelope — first-device setup, approval, recovery self-approval, AK rotation, the v1→v2 upgrade — also signs `userId ␟ deviceId ␟ device public keys` with that epoch's canary-derived signing key (`encodeDeviceAttestationPayload`, domain tag `thunderbolt-device-attestation-v1`) and stores it beside the envelope. Bootstrap and recovery **self-sign** — the keys being attested are the device's own, so the server had no hand in them; an **approver** signs the pending device's keys it just wrapped to; a **rotation** re-attests every recipient with the _new_ canary key, since that is the key the next rotation will derive to verify them.
2. **Every rotation verifies first.** Before wrapping anything, the rotating device checks each served recipient's attestation against the signing key derived from the _old_ canary it opened under its own AK — key material the server cannot produce. A recipient that fails, or carries no attestation at all, fails the **whole rotation** closed (`DeviceAnchorError`) rather than being silently dropped: dropping would lock a legitimate device out of the new AK on the strength of a check the user never saw, and an unverifiable recipient — tampering, or a row predating the attestation column — is something the user should be told about. The one exemption is a device being revoked: it is skipped, not verified, since demanding a valid attestation from the device being removed would let it block its own revocation.

The implementation details mirror the recovery anchor's, with one addition: **`deviceId` is bound into the payload**, not just the keys — otherwise a valid attestation could be moved onto a _different_ row whose keys the attacker also controls, and the signature would still check out. The domain tag keeps a recovery attestation from being replayed onto a device row (both sign a tuple of public keys with the same epoch key). No epoch counter is needed, for the same reason as before: the signing key is re-derived from a fresh canary on every rotation, so an older epoch's signature simply doesn't verify. The server stores, serves and requires attestations on rotate/upgrade payloads. Cross-device approval also verifies the submitted attestation against the locked target row using the stored signing public key. That check protects races on an honest backend; a malicious server can replace its stored metadata and verification key. During rotation, the client verifies recipients using the signing key it derives locally.

Approval now binds the recipient before wrapping: the pending device computes a versioned, 256-bit fingerprint from its authenticated account id, device id, and canonical local P-256 and ML-KEM public keys. The trusted device confirms it (by default through the [approval code](#adding-a-device-approval), with the fingerprint typed in as the fallback) and verifies the immutable recipient snapshot before fetching a proof, checking the source AK against its existing witness, wrapping, or attesting. Migration establishes only the migrator's local self keys; normal siblings return to this verified approval flow. Attestations then authenticate membership for every later rotation. `e2e/e2ee/attacks/device-key-injection.spec.ts` guards rotations; the substitution case in `multi-device.spec.ts` and `e2e/e2ee/attacks/approval-code-substitution.spec.ts` guard approval.

### Minting a DEK

There is deliberately **no standalone "add a key" endpoint**. An earlier design had one (`POST /encryption/keys`), retired because it was a poison surface three different ways:

- **Not atomic.** An AK rotation is _documented_ to sometimes ask the caller to retry (stale local state). When the DEK mint was its own request running before the rotation, every retry minted another keyring row — a user on a flaky connection slowly grew their keyring toward a size where no rotation payload could cover it at all.
- **Strandable.** A device holding an outdated AK could still pass the `rotate` proof (which attests key possession, not AK freshness) and insert a DEK wrapped under the _old_ AK — a row nobody could ever open again.
- **Plantable.** A malicious in-page script on a trusted device could mint arbitrary unopenable rows with a valid proof.

Now the mint is the optional `newPrimaryKey` field on `POST /encryption/rotate`: a failed rotation adds _nothing_, and the minted DEK is wrapped under the very AK the same request installs, so it can never be stranded. The new `key_id` is chosen client-side as the **smallest unused canonical counter** (unpadded decimal, ≤ 15 digits — `keyIdPattern`) — picking the first hole rather than "max + 1" means a maliciously planted row with a giant id is simply inert, instead of breaking the arithmetic (`max + 1 === max` past 2^53) or pushing the next id out of the grammar the server itself validates. The server independently validates the grammar on `newPrimaryKey`, rejects an id that already exists, and asserts the insert actually happened; the re-wrap path stays deliberately permissive about ids that _already_ exist (`^[^:]+$`), because an account may carry a row that predates the grammar or was planted — rejecting it there would make that account permanently unrotatable.

The effect is the hierarchy's promise: new writes carry the new `key_id` on the wire, every old value still names its old key and keeps decrypting through the retained keyring, and zero rows are re-encrypted. This buys forward secrecy over _future_ writes — anyone who somehow held the old primary learns nothing about data written after the flip. And the canary is untouched — it's sealed under the AK, which a DEK flip doesn't change.

### How other devices catch up

A rotation performed on device A must not break devices B and C. Two mechanisms, both self-healing, no push needed:

- **Polling:** `key_version` rides along on `GET /encryption/canary` (the metadata fetch clients already do at unlock). A bump means "your envelope was replaced — go fetch it."
- **Failure-driven refresh:** when a device tries to unwrap a DEK and its stored AK doesn't fit (a rotation happened elsewhere), the codec escalates to `refreshAK()`: re-fetch this device's _new_ envelope, unwrap the new AK, re-stage the keyring. The staging code probes the keyring against the local AK _before_ writing, so IndexedDB can never end up holding DEKs the stored AK can't open. A served **empty** keyring is refused before any of this: DEK `"0"` is minted at setup and retained for the life of the account, so an empty answer is never legitimate — and accepting one would be destructive rather than merely withholding, because the currency probe reads "nothing to unwrap" as current and the stage-then-prune would then delete every staged DEK this device holds, including the only local copies a poisoned keyring is repaired from.
- **Adoption also resets the codec's sticky pointer.** The in-memory primary pointer deliberately survives ordinary cache invalidation (that stickiness is part of the anti-steering defense in [Which key is primary](#which-key-is-primary)) — but after a _verified_ envelope adoption moves the primary, keeping it would leave a warmed surviving device encrypting under the pre-rotation primary — the very DEK the revoked device still holds — for the rest of its session. So adopting a rotation drops every codec cache including the pointer (`invalidateAdoptedKeyring`); the next encode re-reads it from IndexedDB, which only trusted code writes, so this opens no steering surface.

#### Adopting an AK from the server

Catching up means adopting a key the server handed you — so adoption is gated. An envelope is _anonymous_: wrapping needs only the target's public keys, which the server stores, so a well-formed envelope proves nothing about who minted the AK inside it. A malicious server could hand a device an envelope containing an AK _it_ generated, plus a matching fake keyring.

The gate is a **device-local witness to DEK `"0"`'s key material** (`src/crypto/keyring-anchor.ts`): a fixed-plaintext ciphertext encrypted under DEK `"0"`, stored in the device's own IndexedDB as `thunderbolt_keyring_anchor`. Before adopting a served AK, the device unwraps the _served_ DEK `"0"` under it and requires the result to open that witness. A refused adoption writes nothing: the device keeps the AK, keyring and pointer it already had, keeps working, and recovers on its own once an openable envelope is served.

Three things make this work, each easy to get wrong:

- **It survives legitimate rotations.** DEK `"0"`'s _material_ is immutable for the life of a v2 account: bootstrap and the v1→v2 upgrade each mint it once, and every AK rotation **re-wraps the same key**. So a real rotation always opens the witness, and a planted keyring never does. (This is also why the witness is a ciphertext _under_ the key rather than a copy of its wrapping — a wrapping changes on every rotation.)
- **It is minted from local state, never from a served keyring** — otherwise a server could omit `key_id "0"` forever and no device would ever hold a witness. An established device that has an AK but no witness and nothing local to mint from refuses rather than skipping.
- **It is write-once.** A current witness is never rewritten, only replaced when its on-disk format version is superseded. "Re-mint whenever it disagrees" looks like a harmless self-heal and is exactly the relabelling hole.

The costs are deliberate: a device's **first account-key adoption** (approval, unlock through a legacy passkey slot, or recovery with a phrase minted before the [continuity seal](#tying-recovery-to-the-accounts-keys)) is trust-on-first-use — it has no prior witness to the account key's material, even after the recipient fingerprint is verified. (`keyringUnwrapsUnderLocalAK` is _not_ part of this gate — it asks "has my AK fallen behind?", a currency probe; failing it is what triggers an adoption in the first place.)

The witness cannot catch a **rollback to an older honest epoch**: DEK `"0"` is the same in every epoch, so an old envelope served with its old keyring opens it. Two local floors catch it instead, both compared with values sealed inside the envelope (`AKAnchorError('stale-epoch')`):

- **Epoch.** The device stores the `key_version` sealed in the envelope its AK came from (`thunderbolt_ak_key_version`, 0 for a `0x02` envelope). It refuses an envelope that seals an older epoch, or seals none once the device holds a versioned AK.
- **Primary pointer.** Minted key_ids only grow on an honest keyring. A mint takes the smallest unused id, every id below the current pointer was already in use when that pointer was minted, and keyring rows are never deleted, so each new mint is higher. The device refuses an envelope whose sealed pointer is lower than the one in force. Every format seals the pointer, so this also protects installations that are still on `0x02` envelopes against a return across a revocation.

The AK, its epoch and its pointer are written in one IndexedDB transaction (`storeAK`), and every context then drops its cached primary (`dropCachedPrimary`). So a crash, a failed staging or a phrase recovery cannot leave a new epoch encrypting under the old primary. Until the new DEKs are staged, encoding fails closed. Pending key requests keep waiting until that staging, so a decode is not retried against keys that are not there yet. The device also stores the served `key_version` (`thunderbolt_key_version`), but only as a signal to re-adopt. It is never a floor, so forging a higher one alongside an old envelope triggers a re-adoption that the floors then refuse. The same floors apply when an approver rewraps its own envelope for a new device, and when phrase or passkey recovery runs on a device that already holds an AK. Their limits:

- A new device accepts the first envelope it is served, the same trust-on-first-use as its first account-key adoption above.
- Until a device holds a versioned AK, it can still be returned to an earlier `0x02` epoch that sealed the same primary, which is an AK-only rotation such as a phrase change.
- The floors order epochs; they do not prove ancestry. They refuse a passive replay, not an envelope that a holder of an older AK seals at the same or a higher epoch with a higher pointer: the witness accepts it, because DEK `"0"` is the same in every epoch. A revoked device is such a holder. With the server serving it the pre-revocation state and accepting its rotation, the stock client mints a new primary DEK and seals the epoch the other devices already hold, and they adopt a primary the revoked device minted. A modified client can seal any higher epoch. A device the server partitions on an old epoch can do the same and leave out a device revoked elsewhere. Closing this needs authenticated epoch ancestry (THU-890).

### Device revocation

**Every revocation automatically rotates both the AK and the DEK — and the recovery phrase survives untouched.** `revokeDeviceAndRotate` runs two requests: ① **revoke** — the server cuts the device's API access and kills its sessions; ② **one atomic rotation** that replaces the AK _and_ mints the new primary DEK in the same transaction (the `newPrimaryKey` field). The revoked device gets no new envelope, so it's cryptographically locked out of the keyring; future writes use a DEK it never saw; and the fresh canary + signing key mean it can never sign a challenge again — the new canary is sealed under an AK it never receives. The rotation goes last because it's the only step that can't be safely re-run from a partial failure; the phrase survives because step ② re-wraps the new AK to the _stored, attestation-verified_ recovery public keys — wrapping needs only the public half, so the rotation is silent.

```mermaid
sequenceDiagram
    participant T as Trusted device
    participant S as Server
    participant R as Revoked device
    T->>S: POST /account/devices/R/revoke (proof revoke)
    S->>S: revoke R + kill R's sessions
    T->>S: POST /encryption/rotate — new AK + new primary DEK, envelopes exclude R
    Note over S: one atomic tx — R's envelope gone · new canary +<br/>signing key · recovery slot re-anchored (attested)
    R--xS: any API call → 403 revoked
    Note over R: old AK opens nothing new; the new canary<br/>is sealed under an AK it never gets
```

**The sync stream follows within replication latency.** PowerSync verifies its JWT locally and never calls back to the backend, but the sync streams serve the account data only while the requesting device's row is unrevoked, so a connected revoked device loses them, and the rows in them, as soon as `revoked_at` replicates. The token TTL (`POWERSYNC_TOKEN_EXPIRY_SECONDS`, default 300) now only bounds how long a device can keep reconnecting. Uploads go through the backend, which rejects a revoked device immediately.

**And if step ② fails?** That used to be the dangerous corner: the device was revoked at the API but still cryptographically inside the keyring, and nothing said so. An incomplete revocation is now **visible and resumable**: the devices screen surfaces the half-finished lockout with a specific action — retry the rotation, finish the lockout, refresh this device's keys, or change the phrase — depending on what actually failed (a transient error retries; a failed recovery-attestation or witness check is named as possible tampering and routes to a phrase change; see `src/services/revoke-failure.ts`). Re-running a revoke is a server-side no-op, so the whole flow is safely retryable. The server derives the pending-lockout list itself, so a revocation that failed on one device is visible to every other one — and it clocks that list on the **current primary DEK's mint**, not on keyring re-wraps: what actually locks a revoked device out of future writes is a new primary it never held, and an AK-only rotation (a phrase change mints no new primary) must not clear the list while the old primary still serves new writes.

---

## The recovery key: a device made of words

The recovery key is a 256-bit random seed shown once as a **24-word BIP-39 mnemonic**. The crucial design choice: the phrase is **not** the AK, and doesn't derive it. Instead:

```
24 words → seed → PBKDF2-SHA512 (600,000 iterations, per-account kdf_salt)
        → a recovery keypair (ECDH P-256 + ML-KEM-768)
```

That keypair makes the phrase a **virtual device** — the same kind of hybrid keypair every real device has. Its public halves are stored on the server, and the AK is wrapped to them in `recovery_wrapped_ak` — an envelope exactly like any device's. Entering the phrase lands on the same key ladder a device walks.

> [!IMPORTANT]
> **Why the phrase survives AK rotation:** wrapping a key needs only the _public_ half of the recipient's keypair. So any trusted device can rotate the AK and re-wrap the new AK to the _stored_ recovery public keys — without ever seeing the phrase. The phrase keeps working through every silent rotation and every revocation. Only an explicit "change recovery phrase" mints a new seed, new salt, and new keypair (and rotates the AK too, so the old phrase is fully dead).

### Verifying the recovery anchor

That convenience had a hidden edge. The rotating device learns the recovery public keys _from the server_ — and wrapping to them needs no proof of anything. A malicious or compelled server could quietly substitute _its own_ keypair; the very next silent rotation (say, a routine device revoke) would then wrap the new AK to keys the server controls, and the attacker could "recover" the whole account with a phrase of its choosing.

The fix is not to remember the keys locally — a local pin wedges every other device after a legitimate phrase change. The keys are instead **authenticated against key material the server does not have**:

1. **Every write signs.** Every path that establishes a recovery slot (first-device setup, migration, every AK rotation) signs `userId ␟ kdf_salt ␟ recovery public keys` with that epoch's canary-derived signing key and stores it as `recovery_attestation` next to the slot.
2. **Every phrase-preserving rotation verifies first.** Before wrapping anything, the device derives the signing _public_ key locally — by opening the current canary under its own AK, deliberately ignoring the server's `signing_public_key` column — and checks the attestation (`readStoredRecoveryPlan`). Substituted keys can't carry a valid signature, so the rotation fails closed (`RecoveryAnchorError`) instead of handing over the AK.
3. **An explicit phrase change verifies nothing** — it mints the keys itself, so there's nothing served to distrust. It writes a freshly signed slot, which is also how an account whose row predates the attestation gets one.

Replay is free to handle: the signing key is re-minted with every rotation (fresh canary), so an attestation from an older epoch simply doesn't verify at the current one — no version counter needed. A device whose AK fell behind can't open the current canary either, but that's the normal catch-up path: it refreshes its envelope first, then verifies.

Two implementation details are load-bearing. The payload encoder (`encodeRecoveryAttestationPayload`, `shared/e2ee-types.ts`) leads with a domain tag — the challenge payload's nonce is _server-chosen_, so without domain separation a server could try to steer a harvested challenge signature into the anchor check; verification always **reconstructs** the payload from known values and never parses a received one. And the backend only stores and serves the attestation, requiring its _presence_ (`assertRecoveryCoverage`) but never verifying the signature — it would be checking a value against a key from the same request, so it could not detect the adversary that matters. The worst a lying server can still do is _withhold_ the attestation, which blocks the rotation — a visible failure, never a takeover.

### Recovery re-anchor step-up + security emails

The attestation authenticates the **account** — any keyring holder signs a valid one — not the **human**. So a still-trusted attacker (a malicious in-page script, someone at an unlocked laptop) could run the perfectly legitimate change-phrase flow and silently replace the recovery phrase with one it chose. Two controls close that:

- **Step-up gate (server-enforced).** `POST /encryption/rotate` compares the request's recovery public keys against the stored ones — intent derived from _effect_, never from a client-declared mode, since the client may be the attacker. Differing keys (a phrase change) require `stepUpOtp`: an 8-digit code minted server-side and emailed to the **session's** email. Refusals are `403 { code: 'step_up_required' | 'step_up_invalid' }`; the client maps them to `StepUpVerificationError` (never `RotationStaleError` — no refresh, just re-prompt). The code is consumed only after the rotation **commits**, so a rotation that fails midway retries with the same code. Matching keys — revocation's silent re-anchor — never see the gate: one-click revoke stays one-click. `POST /encryption/step-up/request` mints + emails the code (trusted devices, plus pending devices on a scheme-1 account that show the possession proof, for [v1-phrase recovery](#migration-v1--v2-absorb--permanent-dual-read); 30s cooldown). The cooldown is enforced _inside the mint's transaction_, against the outstanding row's own `createdAt` under a per-identifier advisory lock — shared by every replica, atomic with the mint (an in-process map was per-replica, raceable across the email send, and never evicted), and clocked from the mint rather than a successful send, so a mail-provider failure cannot leave a live code behind with no cooldown recorded. The UI flow is confirm → code entry → phrase display. The interim factor is an email OTP; a passkey/PRF assertion is the planned upgrade.

  The code shares Better Auth's `verification` table but is **not** a Better Auth OTP: `backend/src/lib/step-up-otp.ts` stores it under `<action>-step-up-otp-<email>` (for example `recovery-phrase-change-step-up-otp-<email>`), outside the `<type>-otp-<email>` grammar Better Auth builds every identifier from over a closed type enum. The action prefix also scopes the cooldown, attempt budget and consumption, so a code emailed for one action cannot be spent on another. That is load-bearing — Better Auth's own `POST /email-otp/check-verification-otp` is **unauthenticated** and email-keyed, so a shared row would let anyone who knows the address spend its attempt budget and durably block the owner's phrase change. Owning the row means the app owns code generation, the 3-attempt budget, the timing-safe compare, and expiry; requests rotate the code rather than reusing it, since every door to these rows is authenticated and cooldown-gated — trusted-device for the recovery-phrase action, a pending device on a scheme-1 account that shows the possession proof for the `v1-phrase-recovery` action, session-only for account deletion, so an account that never set up E2EE can still delete itself.

- **Security emails (out-of-band).** Every event where the recovery anchor moves or a device gains access notifies the account email — the channel an in-origin attacker cannot suppress: recovery phrase changed, recovery phrase _used_ (a device self-approved via phrase, or upgraded the account with the v1 phrase), device approved (with the approver's name), bridge connected (first registration only), and encryption set up / upgraded. Senders live in `backend/src/lib/security-notifications.tsx` and fire AFTER the transaction commits, fire-and-forget — a mail failure never fails a committed security operation. (Enrolling a passkey slot is the exception: it sends no email — see [the passkey slot](#the-passkey-slot-a-second-virtual-device).)

### Recovering on a fresh device

```mermaid
sequenceDiagram
    participant U as User
    participant N as New device
    participant S as Server
    U->>N: enter the 24 words
    N->>S: GET /encryption/canary
    S-->>N: kdf_salt · recovery pubkeys · recovery_wrapped_ak · canary
    N->>N: seed + salt → derive keypair (PBKDF2, 600k rounds)
    N->>N: typo check — derived pubkeys == stored pubkeys? (free, offline)
    N->>N: unwrap AK (+ sealed primary pointer) from the recovery envelope
    N->>S: POST /devices (register — pending is fine)
    N->>S: GET /encryption/keys/0
    S-->>N: wrapped DEK "0"
    N->>N: continuity seal vouches for DEK "0" ✓
    N->>N: unwrap canary under the AK — epoch matches ✓ (DEK "0" → local witness)
    N->>S: GET /encryption/challenge?operation=approve
    S-->>N: nonce
    N->>N: derive signing key from the canary seed → sign proof
    N->>S: POST /devices/{ownId}/envelope (own envelope + self-signed attestation + proof) — self-approve
    S-->>N: trusted — sync resumes
```

Every earlier concept shows up: the derivation is deterministic, so a correct phrase reproduces the stored public keys byte-for-byte — that's the free typo check. The continuity seal ties the AK the phrase opened to the account's DEK `"0"`, and the canary verifies the epoch, both before anything is persisted. The self-approval is the "pending device that legitimately holds keys" case — the phrase, not another device's blessing, is what opened the account. One deliberate exception: recovery is _not_ gated by the local witness (an established device still refuses a recovery slot older than its AK's epoch, see [Adopting an AK from the server](#adopting-an-ak-from-the-server)) — the phrase is the account's break-glass, and a break-glass that the thing it rescues you from can disable would be no break-glass at all. (It re-mints the witness only on a device that held no AK; on a device that still holds one, the witness is left alone — a phrase without a seal does not authenticate the AK, so re-minting there would turn "talk the user into a recovery" into a witness bypass.)

### Tying recovery to the account's keys

The recovery envelope is as anonymous as a device envelope: wrapping needs only the recovery public keys, which the server stores. A malicious server can mint its own AK, DEK `"0"`, canary and signing key, wrap that AK to the real recovery keys, and sign a matching recovery attestation, because the attestation is signed by whoever holds the current AK. An established device would refuse that AK at its local witness check. So the server first revokes the device. The client gets `403 DEVICE_DISCONNECTED` and wipes its keys, witness included. On the wiped device the correct phrase then opens the forged envelope, and every check that compares one served artifact with another passes.

The **continuity seal** closes that gap. Whenever a phrase is minted (first-device setup, phrase change, v1 → v2 upgrade), the device encrypts a fixed sample under DEK `"0"` and MACs it with an HMAC key derived from the phrase (`sealRecoveryContinuity` in `src/crypto/recovery-key.ts`). The server stores the result as `recovery_continuity`. Recovery unwraps the served DEK `"0"` under the AK the phrase opened, and it needs both the MAC and the sample to verify before it trusts, stores or signs anything; otherwise it throws `RecoveryContinuityError` and the device stays as it was. The server holds neither DEK `"0"` nor the phrase, so it cannot make a seal its own DEK `"0"` passes. The MAC sits outside the sample so that devices holding DEK `"0"`, revoked ones included, learn nothing about the phrase key.

DEK `"0"` never changes, and the phrase changes only through an explicit phrase change, so a silent rotation keeps the stored seal. The server replaces it only when the recovery public keys change, and ignores a seal sent with a same-key rotation.

The `kdf_salt` records which phrases have a seal: salts minted since the seal existed start with the bytes `tb-rc-v1`. A wiped device can trust that tag because recovery only goes ahead when the phrase and the served salt re-derive the stored public keys, and finding another salt that does so takes the phrase. A server that strips the seal makes recovery fail closed; it cannot move the account onto the unsealed path.

Compatibility:

- Phrases minted before the seal have fully random salts and no seal. Their recovery stays trust-on-first-use, as before. Changing the recovery phrase gives the account a seal.
- The backend must be live before the client that sends the seal. An older backend silently drops the unknown `recoveryContinuity` field, so a phrase minted against it gets a tagged salt with no stored seal, and its recovery is refused until the phrase is changed. Ship the backend change (one nullable column, no sync-rule change) and let it roll out before the client, as with a new synced table.
- A client from before the seal mints untagged salts, sends no seal, and checks none during recovery. Raise `MIN_APP_VERSION` past the release with the seal to retire that path.
- Pre-seal phrases have no cutoff. They stay accepted as trust-on-first-use, and each device they recover is marked [unverified](#unverified-devices), until a separate product decision ends them.
- Passkey slots have their own seal; see [the passkey seal](#the-passkey-seal).

### Unverified devices

A device that adopts an Account Key without a continuity check (recovery with a pre-seal phrase, or an unlock through a legacy passkey slot) stores `thunderbolt_ak_unverified` next to its keys. The marker is written before the AK, and only `clearAllKeys` removes it. Such a key may be one a server minted, so the device must not extend trust in it. Before any request, it refuses to approve a pending device, approve a CLI sign-in, enroll or migrate a passkey, change the recovery phrase, or build a new recovery or passkey seal (`UnverifiedAccountKeyError`, or the `unverifiedDevice` failure for CLI sign-ins). It keeps its session and data, and can still deny and revoke devices, remove passkeys, sign out and delete its local data. Rotations it runs re-wrap to the existing trusted set and never carry a new seal.

The marker stays until this device deletes its local keys, even after another device seals the phrase or the passkey: the sealing proves nothing about the key this device already holds. To re-verify, the user signs out with "Delete data from device", signs in again, and is approved by a device that was trusted before, or recovers with a sealed phrase, or unlocks with a sealed passkey. Preferences shows this device as unverified, with those steps, for as long as the marker exists.

Trusted devices see a banner, a Settings marker and a status card while the account's phrase or passkey has no seal, and can migrate either from there. That warning depends on the server reporting `recovery_continuity` and `passkey_continuity` honestly. A malicious server can hide it, and the client cannot tell, because checking a seal takes the phrase or the passkey. The warning is a migration aid for an honest backend; the cryptographic protection starts only when a trusted device mints the sealed phrase or the sealed passkey slot.

---

## The passkey slot: a second virtual device

An account can enroll its **one passkey** (sign-in and sync share it) as a second virtual device, so a new device can unlock sync without approval from another one. It is built exactly like the recovery slot; the only difference is where the secret comes from:

```
passkey + fixed PRF salt --WebAuthn PRF--> 32 bytes
        --HKDF-SHA256 (info '…passkey-ecdh-v1' / '…passkey-mlkem-v1')--> hybrid keypair
```

No PBKDF2 stretch: the PRF output is already uniformly random, and nobody can compute it without the passkey — not the server, not a stolen session. The PRF salt is fixed for the app and not secret; the authenticator mixes it with a per-credential secret. Like the recovery labels, the salt and the HKDF labels are wire contracts (`src/lib/passkey.ts`, `src/crypto/passkey-key.ts`).

| Recovery slot                                                                       | Passkey slot                                                                                     |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `recovery_*` columns on `encryption_metadata`                                       | `passkey_*` columns (including `passkey_credential_id`)                                          |
| Always present on v2                                                                | Optional — all five null until enrolled                                                          |
| Attested over `userId ␟ kdf_salt ␟ public keys`                                     | Attested over `userId ␟ credentialId ␟ public keys`, own domain tag                              |
| Re-wrapped by every rotation after the attestation verifies (`RecoveryAnchorError`) | Same (`PasskeyAnchorError`)                                                                      |
| Changed by a rotation with a new plan, behind the step-up code                      | **Enrolled** by a rotation with a new plan — no step-up; **removed** by a rotation that omits it |
| Opened by `recoverWithKey`                                                          | Opened by `unlockWithPasskey` — the same self-approval tail                                      |

- **Enrollment** happens in the sync setup modal — after the recovery phrase on the first device, or after a joining device gets in — and only while the account has no slot. Preferences → Passkey → Add enrolls it too when the account has no passkey and this device holds the sync keys; on a device without them, Add creates a sign-in-only passkey. `enrollPasskey` runs `runAKRotation` with the new passkey plan and the stored recovery plan, so the phrase survives.
- **Unlock** is offered on the approval screen when a slot exists. The PRF output comes from a _local_ assertion (random challenge, nothing verified server-side): the output itself is the proof.
- **Removal** (Preferences → Passkey) rotates the slot away first — minting a new primary DEK, so someone who unwrapped the slot without enrolling a device cannot read later writes — then deletes the passkey. It stops _future_ unlocks only: a device that already unlocked through the slot is a trusted device and keeps access until it is revoked. The server refuses to delete a passkey that still holds the slot, because the slot would keep opening the AK with no row left to show or remove it.
- **Never blocks revocation.** Device revocation (and finishing a lockout) drops a passkey slot whose attestation fails, or whose keys can't be wrapped to, instead of refusing to rotate: revocation is the emergency path, and dropping the slot only removes access. Every other rotation still fails closed on it (`PasskeyAnchorError`), and removing the passkey is the way out.
- **A slot always has its passkey.** `passkey_credential_id` is a foreign key to the `passkey` row, so the row can't be deleted while the slot exists — not even by a delete racing an enrollment, which the delete hook's check alone can't stop. A new slot must also name one of the user's own passkeys.
- **Omission clears.** A rotation that carries no passkey fields clears the slot. A client that knows nothing about passkeys therefore fails safe — it revokes passkey unlock rather than becoming unable to rotate.
- **A sealed slot authenticates the AK; a legacy one does not.** See [the passkey seal](#the-passkey-seal). A legacy slot opens whatever is wrapped to its stored public keys, so unlocking through it is trust-on-first-use and marks the device [unverified](#unverified-devices).
- **Security emails:** the server cannot tell a passkey self-approval from a phrase one, so it sends the same "recovery phrase used" notification. Enrolling a passkey slot sends no email.
- **Off by default.** `PASSKEY_ENABLED=true` turns passkeys on, and only in consumer auth mode — an SSO deployment leaves credentials to its IdP.

The trust this adds — whoever controls the passkey, including its synced provider, can unlock the data — and the missing step-up on enrollment are listed in the [threat model](e2ee-threat-model.md#known-and-accepted).

### The passkey seal

New and migrated slots are sealed. A sealed slot derives its keypair from the same PRF output under v2 labels (`thunderbolt-passkey-ecdh-v2`, `thunderbolt-passkey-mlkem-v2`), plus an HMAC key (`thunderbolt-passkey-continuity-key-v2`). `passkey_continuity` holds a sample encrypted under DEK `"0"` (AAD column `passkey_continuity`, plaintext `thunderbolt-passkey-continuity`) and an HMAC over `thunderbolt-passkey-continuity-v2 ␟ userId ␟ credentialId ␟ iv ␟ ciphertext`, the shape of the recovery seal with its own domain, AAD and credential binding (`src/crypto/continuity-seal.ts`, `src/crypto/passkey-key.ts`).

The format is read from the keys, not from a server field. `unlockWithPasskey` derives both keypairs from the PRF output and compares them with the served keys:

| Served keys match | `passkey_continuity`                       | Result                                                     |
| ----------------- | ------------------------------------------ | ---------------------------------------------------------- |
| sealed derivation | valid for this DEK `"0"`, user and passkey | verified unlock                                            |
| sealed derivation | missing, malformed or invalid              | `PasskeyContinuityError`; nothing stored or trusted        |
| legacy derivation | null                                       | trust-on-first-use unlock; the device is marked unverified |
| legacy derivation | present                                    | `PasskeyContinuityError`: a legacy slot never has a seal   |
| neither           | any                                        | `ValidationError`                                          |

The check runs after DEK `"0"` is unwrapped and before the canary is opened, anything is stored, the attestation is signed or the self-approval is posted. Stripping the seal fails closed, because the keys still identify the slot as sealed, and the server cannot build a legacy slot for a passkey it never saw in legacy form.

- **Enrollment** writes a sealed slot with a seal from local DEK `"0"`. Against a backend without the column (`passkey_continuity` absent from the metadata) it fails with `PasskeyContinuityUnsupportedError` instead of writing a slot that could never unlock.
- **Migration** (`migratePasskeyContinuity`, the "Update passkey" action) runs on a verified device after a real PRF ceremony with the slot's credential. If the PRF output derives the stored legacy keys, one rotation rewrites the slot sealed and keeps the recovery slot, its attestation and its seal as stored. A slot already sealed is left alone; a passkey that derives neither format is refused (`PasskeyMismatchError`).
- **The backend's rules**: no slot clears the seal; a slot whose credential or keys changed stores the sent seal, or null; unchanged keys keep the stored seal and ignore any sent one.
- **Residual.** A passkey enrolled before the seal has legacy public keys the server already stored. After its migration, a malicious server can still replay that legacy slot with an AK of its own to a wiped device. The device takes the legacy path and is marked unverified, so it cannot seal, approve or change anything. A trusted device's next rotation refuses the replayed slot, because its attestation is from an older epoch (`PasskeyAnchorError`). Legacy slots have no cutoff yet.

---

## Request flows

### First device setup

Everything is created client-side and lands on the server as **one atomic bootstrap** (`POST /devices/:id/envelope`, allowed only when no encryption metadata exists yet, and only for the caller's own device). Half-configured accounts cannot exist — the transaction writes everything or nothing.

```mermaid
sequenceDiagram
    participant U as User
    participant D as First device
    participant S as Server
    D->>D: generate ECDH + ML-KEM keypairs
    D->>S: POST /devices (public keys)
    S-->>D: registered
    D->>D: mint 24-word phrase → derive recovery keypair
    D->>D: generate random AK · mint DEK "0" wrapped under it
    D->>D: seal canary under the AK → derive signing key
    D->>D: wrap AK (+ primary pointer) for self + recovery keypair · sign recovery + own attestations
    D->>S: POST /devices/{ownId}/envelope — full bootstrap payload
    S->>S: one tx: metadata + keyring + envelope → device trusted
    S-->>D: trusted
    D->>D: store keyring first, AK last (AK present ⇒ keyring complete)
    D->>U: show the 24 words — once
```

One ordering rule shared by every phrase-minting flow (setup here, the [phrase change](#change-recovery-phrase), the [migration](#migration-v1--v2-absorb--permanent-dual-read)): the client records "a phrase is owed to the user" **before** the commit request, not after. A lost response is not a failed request — the server may have committed and anchored recovery to a phrase that now exists only in a variable the error path discards, leaving an account whose recovery slot nobody can open and nothing recording that a phrase is owed. Marked first, the worst case is one unnecessary prompt; the marker is cleared again on every rejection that proves the server did _not_ commit (a step-up refusal, a staleness 400/409, a lost migration CAS). The unsaved-phrase prompt that picks the marker up on the next launch also finishes what setup started: confirming the phrase is what switches sync on, so a tab closed on the words screen doesn't leave a configured account silently not syncing.

### Adding a device (approval)

```mermaid
sequenceDiagram
    participant N as New device (pending)
    participant S as Server
    participant T as Trusted device
    N->>N: generate ECDH + ML-KEM keypairs
    N->>S: POST /devices (public keys)
    S-->>N: trusted false — wait for approval
    N->>S: POST /devices/me/approval-session { sessionId, commitment = H(X, nB) }
    Note over S,T: the pending device appears on the trusted<br/>device via the synced devices table
    T->>T: Approve → snapshot the recipient tuple
    T->>S: GET /devices/N/approval-session → sessionId + commitment
    T->>S: POST /devices/N/approval-session/challenge { nA }
    N->>S: GET /devices/me/approval-session (polling) → nA
    N->>N: record nA, show code = H(X, T, nA, nB) mod 100
    N->>S: POST /devices/me/approval-session/reveal { nB }
    T->>S: GET /devices/N/approval-session (polling) → nB
    T->>T: check commitment, offer its code among 6 → user taps the code N shows
    T->>T: re-verify commitment + code against the snapshotted recipient
    T->>S: GET own envelope + GET challenge (approve)
    S-->>T: envelope + nonce
    T->>T: verify source AK witness → rewrap to confirmed keys
    T->>S: POST /devices/N/envelope { wrappedCK, attestation, proof }
    S->>S: verify proof + attestation against locked row → mark N trusted
    N->>S: GET /devices/me/envelope (polling)
    S-->>N: envelope + recipient attestation
    N->>N: verify local recipient → persist AK + keyring → sync starts
```

Note what the trusted device does _not_ do: it never exports its stored AK (non-extractable). `rewrapAK` opens the device's own envelope into a temporary in-memory key and wraps that for the newcomer — carrying the sealed epoch and pointer along unchanged, in the same layout. What it _does_ do beyond wrapping: it signs a [device attestation](#verifying-the-device-list-device-attestations) over the pending device's id and keys, which is what lets the next rotation tell this device apart from a row the server invented. Denying instead calls `POST /devices/:id/deny` with a `deny` proof.

**The approval code.** The normal confirmation is a 2-digit code (00 to 99) both screens derive by commit-then-reveal, a short authentication string in the style of Bluetooth Numeric Comparison. Both sides hash `X = JSON.stringify(["thunderbolt-device-approval-sas-v1", "approve-account-key", "p256+mlkem768", "decimal-2", accountId, deviceId, ecdhPublicKey, mlkemPublicKey, sessionId])` over the same canonical keys as the fingerprint. The new device draws `nB` (32 random bytes, memory only) and posts `SHA-256(["commit", X, nB])` before any challenge exists. The trusted device snapshots the tuple, the session id and the commitment, then sends `nA`. The new device records the first `nA` for its session, reveals `nB` once, and shows `SHA-256(["sas", X, trustedDeviceId, nA, nB])` reduced mod 100 and zero-padded to two digits. The trusted device checks the commitment, derives its own code from its snapshot, and offers it among five random decoys, in two rows of three; one tap on the code the new device shows approves, and `approveDevice` re-verifies commitment and code from the snapshot before any key work. The server sees `nB` only after it has committed to everything else, so it cannot choose keys that make the two codes collide: one chance in a hundred per attempt, with nothing to grind offline, and the trusted device stops after three unsuccessful attempts per 24 hours. An attempt is single use (the first challenge wins, one reveal, 10-minute expiry), and a new one needs **New code** on the new device. The relay is `backend/src/api/device-approval-sessions.ts`; the server only enforces ownership and ordering. Code and tests live in `src/crypto/device-approval-code.ts`.

Each trusted device allows three unsuccessful code attempts per 24 hours, across all pending devices, in `localStorage`. An attempt counts before its challenge leaves the device, because a server holding the challenge can already work out the code; it is forgiven only when it ends in approval, so a refused challenge, a closed dialog or a timeout still counts. Tabs reserve attempts under one Web Lock, so two tabs cannot both take the last one. Past that limit the dialog opens on the fingerprint. The limit is local on purpose: neither a malicious server nor a stolen session can reset it. A user who taps without comparing still picks the trusted device's own code one time in six; see the [threat model](e2ee-threat-model.md) residual.

**The fingerprint (fallback).** Both screens keep it behind **Use fingerprint instead**, and it is the only path when the new device runs a build without approval codes (the trusted device finds no session) or the backend lacks the relay (the new device cannot start one). The fingerprint is the complete SHA-256 digest over a JSON array containing `thunderbolt-device-approval-v1`, account id, device id, and the canonical base64 public keys. It is displayed as sixteen uppercase groups of four hex digits. Only ASCII spaces, hyphens and case are ignored in user input. A row change while the dialog is open cannot retarget the wrap: the service receives the captured tuple, and an honest backend rejects an attestation that no longer matches the row inside its advisory lock.

Before first adoption, both approval polling and migration following verify the returned attestation against the account and the receiver's own keys, before any AK/keyring/pointer writes. Established devices retain their DEK-0 witness check on refresh. Receiver verification is defense in depth: a server that supplies its own AK and canary can sign a self-consistent attestation, so it cannot replace the pre-wrap fingerprint as the disclosure control.

Roll out the backend first so device-envelope responses include attestations, then updated clients. An honest deployment can set `MIN_APP_VERSION` to the release introducing fingerprint approval. Every gated request must then carry an accepted `X-App-Version` header at or above that minimum; a malicious server can ignore this policy. Old approvers do not perform fingerprint checks, and the server cannot prove that a human compared a code. A pending client from a release before fingerprint approval shows no fingerprint. Update it before approving it from an updated device. The current recovery phrase or a passkey enrolled for sync remains an alternative where the client supports that unlock method. Older migrators sending sibling envelopes fail closed against the new endpoint. When adopting an AK for the first time from a served device envelope, updated receivers require the attestation in that response; established devices keep their local witness check during refresh. Fingerprint approval needed no database migration or sync-rule change. The approval code adds one backend-only table, `device_approval_sessions`, and no sync-rule change; deploy the backend first, since clients facing an older backend fall back to the fingerprint. Both the approver and the new device must run trusted code: a malicious web host can modify either side's JavaScript. Independently distributed desktop/mobile builds provide the stronger boundary. Previously disclosed Account Keys are not repaired by this change.

### Returning device

Keypair present in IndexedDB but no AK: fetch own envelope → unwrap AK → verify recipient attestation → stage keyring → done. This completes without another approval only when the existing envelope is available, opens and passes verification.

### Change recovery phrase

`changeRecoveryPhrase` = the same atomic AK rotation, but anchored to a _freshly minted_ phrase instead of the stored public keys: new seed, new salt, new recovery keypair, new AK, full keyring re-wrap, every device envelope re-issued, new canary + signing key, `key_version++`. Because the recovery keys _differ_ from the stored ones, the server demands the **step-up email code** first — confirm → enter the 8-digit code → the new phrase is shown once. The old phrase stops working. Rows re-encrypted: 0.

### Sign out

All local key material is cleared (DEK ids are enumerated dynamically, not from a static list, so nothing is orphaned) and codec caches reset. Next sign-in makes this a new device.

---

## Migration (v1 → v2): absorb + permanent dual-read

v1 accounts had a single "Content Key" (CK) that both gated access _and_ encrypted data, with no AAD. v2 migrates them with **zero data loss and zero re-upload**. One device becomes the **migrator**; other active normal devices return to pending approval and become **followers** after fingerprint verification:

```mermaid
flowchart TD
    A["Unlock — what does the server say?"] -->|"scheme 1 · holds the CK"| M1
    A -->|"scheme 2 · no local AK"| F1
    A -->|"scheme 1 · pending · v1 phrase"| P1["Import the phrase as the CK"] --> M2

    subgraph Migrator
    M1["Unwrap legacy CK from own v1 (0x01) envelope"] --> M1b["Verify: the CK decrypts real legacy data"]
    M1b --> M2["Decrypt canary with CK (v1-style, no AAD) → possession proof"]
    M2 --> M3["Mint fresh AK + primary DEK 0 + new phrase ·<br/>absorb CK as read-only v1 slot"]
    M3 --> M4["POST /encryption/upgrade (nonce + proof;<br/>a pending device adds the emailed code)"]
    end

    M4 -->|"200 — won the CAS flip 1 → 2"| W["Persist keys locally ·<br/>show the new phrase once"]
    M4 -->|"409 — another device won,<br/>nothing was persisted"| F1

    subgraph Follower
    F1["Await verified approval → unwrap own envelope<br/>→ verify local recipient attestation"] --> F2["Fetch the full keyring"]
    F2 --> F3["Continuity check — decrypt one real<br/>legacy row via the v1 slot"]
    end

    F3 -->|"auth tag verifies"| P["Persist AK + keyring — done"]
    F3 -->|"fails — planted keyring"| X["Reject — nothing persisted;<br/>the check re-runs next time"]

    style W stroke:#2e7d4f
    style P stroke:#2e7d4f
    style X stroke:#b4373c
```

The pieces worth understanding:

- **The possession proof.** Pre-migration accounts have no signing key, so challenge-response can't gate this — instead the migrator proves it holds the CK by decrypting the stored v1 canary with it and presenting the recovered secret; the server checks `hash(canarySecret) == canary_secret_hash` (the retained v1 anchor). An `upgrade` nonce is consumed purely for replay protection. The proof is weaker than it looks: the canary secret is static, and every v1 client sent it in plain on approve, deny, revoke and node-id requests, so anyone who ever saw it can present it without the CK. That is why the proof alone only lets an already-trusted device migrate.
- **Recovery with the v1 phrase.** A v1 phrase is BIP-39 of the raw CK, so when no device holding the CK is left, a pending device can migrate the account from the phrase: it imports the words as the CK, opens the v1 canary with it locally (a wrong phrase stops here, with nothing sent), and runs the same commit as the migrator. Because the server can't tell the CK from the replayable proof, `/encryption/upgrade` admits a pending regular device only with an emailed step-up code as well (its own `v1-phrase-recovery` action, so the email describes the access being granted), checked after the proof and before any write and consumed only on commit, and it trusts the caller in the same transaction. The code request itself carries the possession proof, which the server checks before emailing the owner, so a session alone can neither send that email nor replace an outstanding code. The wizard asks for the code after the phrase, then shows the new phrase as a replacement. The CK comes from the user, not a served envelope, so the migrator's continuity check below does not apply; the canary decrypt is the proof.
- **The migrator verifies before absorbing.** The CK it unwrapped from its own served envelope must actually decrypt real legacy data before it is absorbed into the keyring as the `"v1"` slot — the same continuity check followers run, applied at the source, so a forged envelope can't poison the slot everyone else inherits.
- **Migration recipients.** The only device envelope is for the migrator's local keys. The recovery slot and any pinned organizational escrow key also receive wrapped copies of the new account key. The migrator never fetches a device-recipient list. Inside the existing advisory lock, the backend first returns 409 for scheme 2, then re-reads the caller (trusted, or a pending regular device recovering with the v1 phrase), checks the possession proof and, for a pending caller, its step-up code, and requires caller-only envelope coverage. The backend removes obsolete envelopes for every non-revoked regular sibling, including siblings already pending or denied. Only trusted regular siblings are demoted to pending and lose their node bindings; pending/denied rows keep their state, and CLI/bridge/revoked rows and envelopes are unchanged. A pending caller (v1-phrase recovery) is trusted after its siblings are demoted, and on that path every regular sibling ends untrusted and not pending instead, so the recovered device is not prompted to approve the device that was lost. Any failed write rolls back the transition, envelope removals, keyring, metadata and nonce together. Siblings regain access through fingerprint-verified approval, the new recovery phrase, or a passkey enrolled for sync.
- **The CAS flip.** The server flips `scheme_version` 1 → 2 with a compare-and-swap as the atomic last step of the transaction. Exactly one concurrent migrator wins; a loser gets 409 before trust or insert checks, has persisted _nothing_ locally (the recovery phrase is shown only on HTTP 200), and waits for verified approval before following.
- **The follower's continuity check.** A follower doesn't blindly trust the keyring it's handed — _before persisting anything_, it decrypts one real synced legacy row with the candidate `"v1"` slot. GCM decryption fails loudly on the wrong key, so a success proves the slot is the genuine CK. Verify-then-persist is the point: nothing is written until the keyring proves itself, so a rejection leaves the device untouched and the check re-runs.
- **Dual-read is permanent.** Legacy rows stay in the v1 format forever and decrypt through the `"v1"` slot; there is no bulk rewrite and no v1-encode path. The `MIN_APP_VERSION` gate is set — and the backend restarted — _before_ the merge deploy rather than as part of it: the frontend and backend deploy independently, so a gate that only goes live with the merge leaves a skew window in which a freshly-deployed v2 bundle talks to a backend still running the pre-change process. Live first, it closes the window where a v1 client could read or write a flipped account.

---

## The sync pipeline

Encryption is a **transform middleware** in the PowerSync pipeline — data is decrypted on the way _in_ and encrypted on the way _out_, transparently to the rest of the app:

- **Download:** the sync stream is intercepted by `installSyncTransformers` (wrapping the bucket storage's `control()`) before anything touches SQLite. `EncryptionMiddleware` decrypts every column in `encryptedColumnsMap` (rebuilding AAD from the row context), so local SQLite holds plaintext and the app reads normal columns.
- **Upload:** the connector's `encodeForUpload` encrypts the configured columns with the primary DEK, binding AAD, before the CRUD batch leaves the device. `encode()` always encrypts — there is no "already looks encrypted, skip it" bypass (a v1 bug that could leak plaintext), and it fails closed.

On Chrome, Edge, and Firefox, the download path runs inside a **custom SharedWorker** so all tabs share one sync connection and key material stays in one place. On Safari and Tauri it runs in a dedicated Worker hosting the same sync implementation, and where multi-tab is off (Android, and the IndexedDB fallback when OPFS is unavailable) it runs in the tab. The worker has keys but _no auth token_, which shapes the key plumbing: the main thread pre-stages the wrapped-DEK keyring (including `"v1"`) plus the primary pointer and `key_version` into IndexedDB at unlock and after every rotation (`stageKeyring`); on an unknown — but grammar-valid — `key_id` the worker signals the main thread over a `BroadcastChannel` to refresh the AK / fetch the missing DEK rather than failing open (invented ids never get this far — they're rejected at parse, and stale key-request attempts are pruned so the channel can't be farmed). See [multi-device-sync.md](multi-device-sync.md#two-sync-paths) and [powersync-sync-middleware.md](powersync-sync-middleware.md).

### Download quarantine

The pipeline also enforces the map in the _inbound_ direction. On a device that holds an AK — a client-local fact; the server-supplied `scheme_version` is deliberately not consulted, since a lying server could use it to switch the guard off — a sync PUT carrying a non-`__enc:` value in a mapped column is suppressed by `EncryptionMiddleware`: the op is flipped to a MOVE, which consumes the op_id and server-supplied checksum (dropping the op outright would fail checkpoint validation) but **writes nothing**. Every legitimate writer encrypts those columns on upload and the backend rejects plaintext uploads to them, so a plaintext arrival has exactly one possible author: the server. A mutated row keeps its previous good value; an injected row never lands; nothing is ever written as NULL. Legacy `__enc:` v1 values stay accepted (dual-read), and decryption itself stays map-blind so stale bundles keep decoding columns their bundled map predates.

---

## API endpoints

All routes are under `/v1`, require an authenticated session, and most also require the `X-Device-ID` header — which must **match the device the session is bound to** (`session.deviceId`, established by the [bind handshake](#devicesession-binding)); an unbound session fails closed, and the header alone grants nothing. Defined in `backend/src/api/encryption.ts`.

| Endpoint                                                                                                                      | Gate                                                                                | Purpose                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /devices`                                                                                                               | session                                                                             | Register a device with its two public keys. Returns `trusted + envelope`, or `pending`. Not capped; approval by another device is.                                                                                                                                                                                                                                   |
| `POST /devices/:id/envelope`                                                                                                  | bootstrap _or_ proof `approve`                                                      | Two shapes: atomic first-device setup (no metadata exists), or store an envelope for approval / self-recovery. Every stored envelope carries the recipient's [device attestation](#verifying-the-device-list-device-attestations).                                                                                                                                   |
| `GET /devices/me/envelope`                                                                                                    | session + device                                                                    | Fetch this device's own AK envelope.                                                                                                                                                                                                                                                                                                                                 |
| `GET /encryption/canary`                                                                                                      | session                                                                             | Account metadata: canary (sealed under the AK), `kdf_salt`, signing public key, recovery slot + attestation + continuity seal, the optional [passkey slot](#the-passkey-slot-a-second-virtual-device), `key_version`, `primary_key_id`, `scheme_version`. The polling heartbeat for detecting rotations and the v2 flip.                                             |
| `GET /encryption/keys` / `/keys/:keyId`                                                                                       | non-revoked device                                                                  | The wrapped-DEK keyring. Pending devices may read (recovery needs it); wrapped keys are inert without the AK.                                                                                                                                                                                                                                                        |
| `GET /encryption/envelope-targets`                                                                                            | non-revoked device                                                                  | The exact device set (+ public keys + attestations) an AK rotation must cover — served from the same predicate the validator uses. The attestation is nullable on the wire (pre-column rows); the client refuses a null, since the server has no verdict to offer about its own list.                                                                                |
| `GET /encryption/lockout-pending`                                                                                             | non-revoked device                                                                  | Device ids revoked whose AK rotation never landed, so any device can offer to finish the lockout. Device-gated on purpose — the canary route is not, and widening what an unbound session learns would deepen a tracked gap.                                                                                                                                         |
| `GET /encryption/challenge?operation=`                                                                                        | non-revoked device                                                                  | Issue a single-use nonce bound to (user, operation, device), ~5 min TTL.                                                                                                                                                                                                                                                                                             |
| `GET /devices/me/bind-challenge`                                                                                              | session                                                                             | Single-use bind nonce, **sealed** to the claimed device's ECDH public key.                                                                                                                                                                                                                                                                                           |
| `POST /devices/me/bind`                                                                                                       | session + opened nonce                                                              | Consume the opened nonce and link the session to the device.                                                                                                                                                                                                                                                                                                         |
| `POST /encryption/rotate`                                                                                                     | trusted + proof `rotate`                                                            | Atomic AK rotation: envelopes (with sealed epoch and pointer, each with its recipient's attestation) + keyring re-wrap + attested recovery slot + optional attested passkey slot (omitted = cleared) + canary + signing key + optional `newPrimaryKey` DEK mint, `key_version++`. Recovery keys that _differ_ from the stored ones additionally require `stepUpOtp`. |
| `POST /encryption/step-up/request`                                                                                            | trusted device, or a pending device on a scheme-1 account with the possession proof | Mint + email the 8-digit step-up code for a phrase change or a v1-phrase recovery (30s cooldown).                                                                                                                                                                                                                                                                    |
| `POST /encryption/upgrade`                                                                                                    | trusted + CK-possession proof + nonce; a pending caller also needs a step-up code   | v1 → v2 migration; CAS-flips `scheme_version`. Loser gets 409. A pending caller (v1-phrase recovery) becomes trusted in the same transaction.                                                                                                                                                                                                                        |
| `POST /devices/:id/deny`                                                                                                      | trusted + proof `deny`                                                              | Reject a pending device.                                                                                                                                                                                                                                                                                                                                             |
| `POST /account/devices/:id/revoke`                                                                                            | trusted + proof `revoke`                                                            | Revoke a device and kill its sessions (client follows with the atomic rotation).                                                                                                                                                                                                                                                                                     |
| `POST /devices/:id/node-id` · `/devices/me/node-id` · `/devices/bridge` · `/devices/allowlist` · `/devices/me/cancel-pending` | varies                                                                              | P2P identity attestation (proof-gated for other devices; self-enroll pinned to the session's device), bridge registration, account allowlist, cancel a pending request.                                                                                                                                                                                              |

All mutating key routes take a **per-user advisory lock** in Postgres (`pg_advisory_xact_lock`) inside their transaction, so approvals, rotations, upgrades, revokes, bridge registrations, and device registrations serialize instead of interleaving. Registration keeps _every read its branches decide on_ inside the lock too — a fast-path read outside it once let a concurrent approval land mid-registration and be silently reset to pending, and a concurrent revoke surface as "Device ID already taken" instead of "revoked". The PowerSync sync routes (`GET /powersync/token`, `PUT /powersync/upload`) resolve their device from the same session binding, and the issued sync JWT carries a server-asserted `device_id` claim — the value comes from the bind-pinned device, never from the client — so a token's blast radius is scoped to the one device it was minted for. Its TTL (`POWERSYNC_TOKEN_EXPIRY_SECONDS`, default 300) bounds how long a device can keep reconnecting; revocation itself cuts the stream through the sync rules (see [Device revocation](#device-revocation)).

## Server-side tables

Defined in `backend/src/db/encryption-schema.ts`. None of these sync via PowerSync — they're plain server tables served only through the API above.

| Table                      | Holds                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `envelopes`                | One row per trusted device: the AK (+ sealed epoch and pointer) wrapped to that device's keys (`wrapped_ck`), plus the [device attestation](#verifying-the-device-list-device-attestations) over its id and public keys. Both are rewritten on every AK rotation — the attestation's signing key is epoch-scoped, which is why it lives here rather than on `devices`. Each device fetches only its own. |
| `encryption_metadata`      | One row per account: the canary (sealed under the AK), `canary_secret_hash` (v1 possession anchor), signing public key, `kdf_salt`, the recovery slot (public keys + wrapped AK) plus its `recovery_attestation` and `recovery_continuity` seal, the optional passkey slot (`passkey_*`), `key_version`, `primary_key_id`, `scheme_version`.                                                             |
| `wrapped_keys`             | The DEK keyring: one row per `(key_id, user)`, the DEK wrapped under the current AK with the key_id bound as AAD. Rows are never deleted; wrappings are rewritten on AK rotation.                                                                                                                                                                                                                        |
| `challenge_nonces`         | Single-use nonces bound to (user, operation, device) with expiry + consumed flag — both the signed challenge ops and the sealed `bind` nonces.                                                                                                                                                                                                                                                           |
| `org_envelopes`            | One row per user when escrow is on: the AK sealed to the pinned hybrid operator key and bound to the user id. Deliberately no fingerprint column — which key an envelope was wrapped to is proven only by unwrapping it.                                                                                                                                                                                 |
| `device_approval_sessions` | One row per pending device: the current approval-code attempt (session id, commitment, challenge and challenger, reveal, 10-minute expiry). Overwritten by each new attempt and deleted with the device. Protocol state only; the devices check every value themselves.                                                                                                                                  |

---

## Enterprise Key Escrow (POC)

An optional, operator-controlled **third recipient** for the AK, alongside device envelopes and the recovery phrase. When `ORG_ESCROW_ENABLED=true`, every AK create/change (first-device setup, AK rotation, v1→v2 upgrade) must include an `orgEnvelope` — the new AK sealed to the operator's hybrid (P-256 + ML-KEM-768) public key — which the server checks is the 0x02 shape and upserts into the server-only `org_envelopes` table (one row per user) inside the same transaction.

**Structurally, escrow is another "virtual device"** — like the recovery phrase, the operator is a recipient known only by a _public_ key, whose envelope carries the AK; every AK change re-wraps to it using only that public half. The differences: the public key lives in the _client build_ rather than on the server, the envelope is bound to the user id rather than carrying an epoch and pointer, the keypair belongs to the _deployment operator_ rather than deriving from a user secret, the private half lives offline, and there's no in-app unwrap at all. A one-way drop box: the app can put the AK in, and only the offline tool can take it out.

**The operator key lives only in the client build** (`VITE_ORG_ESCROW_PUBLIC_KEY`), never on the server. A wrap target served by the very server being defended against is a standing invitation to trust the adversary — a lying server could substitute a key it holds and quietly receive every future AK. With the pin: no build-time key ⇒ no envelope is ever written, whatever the server says; a pin ⇒ always _that_ key. `GET /v1/encryption/org-key` **was deleted**, along with the server's `ORG_ESCROW_PUBLIC_KEY` setting. The server's whole configuration surface is `ORG_ESCROW_ENABLED`, whose only job is making the envelope mandatory so no account slips through unescrowed; what it stores is opaque ciphertext it can neither unwrap nor attribute to a particular key. `GET /v1/config` still surfaces `orgEscrowEnabled` for UI purposes; no client path may drive the wrap target from it. Device approval never touches the org envelope (approval doesn't change the AK).

### Setting up escrow

```bash
# 1. Operator generates the keypair — the private half stays OFFLINE, never on the app server
bun scripts/org-escrow-keygen.ts            # human-readable output
bun scripts/org-escrow-keygen.ts --json     # { publicKey, privateKey, fingerprint }

# 2. Pin the PUBLIC half into the client build (frontend .env — or, for the
#    self-hosted Docker image, the VITE_ORG_ESCROW_PUBLIC_KEY build ARG in
#    deploy/docker/frontend.Dockerfile: it is baked into the static bundle at
#    image build time, so a runtime env var does nothing)
VITE_ORG_ESCROW_PUBLIC_KEY="AgTcqLd4FHba..."   # base64 [0x02][P-256 65B][ML-KEM-768 1184B], ~1.7k characters

# 3. Backend .env — only after the rollout preconditions below
ORG_ESCROW_ENABLED=true
```

**Rollout order matters.** The envelope is REQUIRED once the flag is on, and only clients that carry the wrap path **and pin a key** send one. So enabling escrow has two preconditions, not one: ship a client build carrying `VITE_ORG_ESCROW_PUBLIC_KEY`, raise `MIN_APP_VERSION` past it, and let clients roll over — _then_ set `ORG_ESCROW_ENABLED`. Flip it earlier and every setup, rotate and upgrade 400s (`orgEnvelope is required when org escrow is enabled`) for any client without the pin. The backend must also be on this release or later before that build ships: earlier backends cap `orgEnvelope` at 500 characters in the request schema, which runs before the escrow flag is read, so every setup, rotate and upgrade from a hybrid-pinned client gets a 422 there even with escrow off. Since the server holds no key, there is nothing to keep in sync — but a build pinning the WRONG key escrows to something the operator cannot open, and nothing detects that: the pin and the offline private key must be two halves of the same keypair. Rotating the operator key is a build-and-deploy event. A malformed pin fails loudly on the client at the first AK mint (`importOrgPublicKey` throws), and so does a pre-hybrid P-256-only pin: a build still carrying one cannot set up, rotate or upgrade an account until it is rebuilt with a hybrid key.

### Recovering with escrow (offline only)

```bash
ORG_ESCROW_PRIVATE_KEY=<base64 private key> DATABASE_URL=postgresql://... \
  bun scripts/org-escrow-decrypt.ts \
    --user-id <id> --table <table> --column <column> --row-id <id>

# or, keeping the key at rest in a file instead of the environment
bun scripts/org-escrow-decrypt.ts \
  --user-id <id> --table <table> --column <column> --row-id <id> \
  --private-key-file ./escrow.key --db-url-file ./recovery.dburl
```

**Neither secret may be passed as an argument.** Argv is world-readable for the life of the process (`ps`, `/proc/<pid>/cmdline`) and persists in shell history, and this key opens _every_ escrowed account on the deployment. Each secret comes from its env var or from a file holding just that value — exactly one source, never both; the tool exits rather than guess, and the removed `--private-key` / `--db-url` flags fail with a pointer to rotate whatever was just exposed. Only the _source_ is echoed to stderr, never the value.

Given the operator private key and direct DB access, the tool recovers the AK from `org_envelopes` (a 0x02 envelope opens only with the `--user-id` it was sealed to: its AAD is `[0x02] ‖ user id`), unwraps the DEK keyring, and decrypts a single cell (v2 with AAD, or legacy v1 via the `"v1"` slot). **The wrap target is proven by unwrapping** — identifying which public key an envelope was wrapped to requires the private half, which is why there is no fingerprint column (`org_envelopes` once carried one, stamped by the server from its own config over an envelope it never validated — a label masquerading as evidence: under a key substitution, an operator auditing it saw nothing wrong). An operator holding several historical escrow keys tries each until one opens the row; a wrong key fails with a descriptive error.

### Trade-offs and non-goals

- **Envelope format (0x02):** `[0x02][ephemeral P-256 pubkey 65B][ML-KEM-768 ciphertext 1088B][iv 12B][AES-GCM(raw AK) 48B]`, 1214 bytes, base64. It is the device envelopes' hybrid seal under its own label: ECDH and ML-KEM shared secrets → HKDF-SHA256 (`orgEscrowSealHkdfInfo`, salt = ephemeral pubkey ‖ ML-KEM ciphertext) → AES-256-GCM with AAD `[0x02] ‖ user id`. Recovering the AK needs both P-256 and ML-KEM-768 broken, the same bar as every other copy. Constants in `shared/e2ee-types.ts`; the frontend wrap is `wrapAKForOrg` in `src/crypto/primitives.ts` (no unwrap exists in the app). The earlier P-256-only format (0x01) was retired outright before any deployment used escrow in production, so nothing reads it any more.
- **Bound to the account.** The operator tool finds every row by `user_id`, and nothing it reads names the account: the keyring wraps bind only `key_id`, and a cell's AAD is `table ‖ column ‖ row_id ‖ key_id`. A server could otherwise copy one user's envelope, keyring and data under another user's id, and the operator would decrypt the first user's data as the second's. The user id in the AAD makes the copied envelope fail its tag. What it does not settle is which person a user id belongs to: the server owns the `user` table, and the client seals the id its session reports. The operator must get the user id of the person being recovered from a source they trust, not from the server's own records.
- **Operator key format.** Each side is one versioned string, so a mismatched pair cannot be configured. Public pin: `[0x02][P-256 raw 65B][ML-KEM-768 public 1184B]`. Private key: `[0x02][ML-KEM-768 secret 2400B][P-256 PKCS8]`.
- **Non-goals (POC):** end-user disclosure UI, backfill for pre-escrow accounts, revocation on disable (existing envelopes persist; an AK+DEK rotation while disabled leaves the stale envelope unusable), recovery audit trail, in-app admin decrypt.

`e2e/e2ee/org-escrow.spec.ts` proves the loop end to end: setup escrows the AK, the offline tool recovers a synced row's plaintext. `e2e/e2ee/attacks/org-key-substitution.spec.ts` is the counterpart gate: a server serving an attacker's escrow key must not redirect the escrow, and the operator's key must still recover the row. `e2e/e2ee/attacks/org-escrow-relabel.spec.ts` gates the user-id binding: one account's envelope, keyring and data copied under another user id must not open as that user.

---

## Adding a New Encrypted Column

Add the table and column name to `encryptedColumnsMap` in [shared/e2ee-types.ts](../../../shared/e2ee-types.ts). The middleware handles every column in the map automatically — download decryption and upload encryption (which binds AAD from the row context).

**If plaintext rows for the column already exist server-side, ship a re-encryption data migration in the same change** (the `reencrypt-agents` shape in `src/lib/data-migrations/`): the [download quarantine](#download-quarantine) refuses plaintext in mapped columns, so historical rows would otherwise be quarantined on every device enrolled afterwards. The migration must be a delete+reinsert (a same-value UPDATE diffs to an empty CRUD patch and never changes the server copy) and must not mark itself done when it finds zero local rows.

## Key Files

| File                                         | Role                                                                                                                                     |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/e2ee-types.ts`                       | Cross-boundary contracts: wire prefixes, `encodeAAD`/`canaryAAD`/`dekWrapAAD`, challenge + attestation payloads, `keyIdPattern`, DTOs    |
| `src/crypto/primitives.ts`                   | AK/DEK primitives, hybrid envelope seal/open (0x01 and 0x02 read, 0x03 written), `unwrapLegacyCK`, AES-256-GCM + AAD                     |
| `src/crypto/key-storage.ts`                  | IndexedDB key storage (AK + dynamic `thunderbolt_dek_{keyId}`, ML-KEM at rest)                                                           |
| `src/crypto/canary.ts`                       | Canary mint/unwrap under the AK, deterministic ECDSA signing keypair, recovery + device attestation sign/verify, `recoverCanarySecretV1` |
| `src/crypto/keyring-anchor.ts`               | Device-local witness to DEK `"0"`'s material — gates adopting a server-supplied AK                                                       |
| `src/crypto/device-bind.ts`                  | Client half of the sealed-nonce session↔device bind handshake                                                                            |
| `src/crypto/recovery-key.ts`                 | Recovery seed ↔ BIP-39 mnemonic, `deriveRecoveryKeyPairFromSeed` (KDF), tagged `kdf_salt`, recovery continuity seal                      |
| `src/db/encryption/wire-format.ts`           | v1/v2 wire parse/format + `isV2EncryptedValue` classifier                                                                                |
| `src/db/encryption/config.ts`                | Encryption client config (encrypted-columns map re-export, setup checks)                                                                 |
| `src/db/encryption/codec.ts`                 | Dual-read AES-GCM codec with a key_id-indexed keyring cache                                                                              |
| `src/services/encryption.ts`                 | Service layer: setup, approve, recover, rotate, revoke, migrator + follower                                                              |
| `src/services/revoke-failure.ts`             | Maps a failed revocation to a visible, resumable action                                                                                  |
| `backend/src/api/encryption.ts`              | Backend API: devices, envelopes, keys, challenge, bind, rotate, step-up, upgrade                                                         |
| `backend/src/lib/canary.ts`                  | ECDSA challenge verification + `/upgrade` possession-proof check                                                                         |
| `backend/src/lib/device-bind.ts`             | Server half of the sealed-nonce bind handshake                                                                                           |
| `backend/src/lib/security-notifications.tsx` | Out-of-band security emails (post-commit, fire-and-forget)                                                                               |
| `backend/src/db/encryption-schema.ts`        | Server-only tables: `encryption_metadata`, `wrapped_keys`, `challenge_nonces`, `envelopes`, `org_envelopes`                              |

## Testing

The end-to-end suite lives in `e2e/e2ee/` and runs against a real Postgres + PowerSync service:

```bash
bash scripts/run-e2ee-powersync.sh                       # full suite
bash scripts/run-e2ee-powersync.sh migration.spec.ts     # one spec
```

The script boots `powersync-service/docker-compose.yml` on dedicated ports (5434/8081) and runs `playwright.e2ee.config.ts`. `migration.spec.ts` seeds a real legacy v1 account (hybrid CK envelopes + `__enc:<iv>:<ct>` rows) and proves zero data loss across the migrator, a later-joining follower, and a fresh recovery, plus the concurrent-migrator CAS and the below-min 426 guard. The `e2e/e2ee/attacks/` specs are the red-team regression gates — each names the threat-model claim it defends.

### Running it faster (local)

A cold full run is ~25 min, most of it a `vite build`, the Docker boot, and strictly serial tests. Three levers collapse that — combine them freely:

| Flag / env                           | What it skips                         | Notes                                                                                                                                                                                                          |
| ------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--keep`                             | Docker boot + teardown on repeat runs | Leaves the harness up under a stable compose project (`thunderbolt-e2ee-keep`) and reuses it; a second run's boot is a no-op. Tear down with the command it prints on exit.                                    |
| `--skip-build` (`E2EE_SKIP_BUILD=1`) | the cold `vite build`                 | Reuses the existing `dist/`. Safe for spec/backend-only changes; **do one build after any frontend change** or you test a stale bundle.                                                                        |
| `E2EE_WORKERS=N`                     | serial execution                      | Parallelizes across spec _files_ (`fullyParallel` stays off). `N=4` on a 10-core Mac measured ~2.4× faster and stayed green; the suite is load-sensitive, so raise deliberately and drop back if a run flakes. |

```bash
# once per session (build + boot, kept warm):
bash scripts/run-e2ee-powersync.sh --keep

# full suite thereafter — no rebuild, warm harness, parallel:
E2EE_WORKERS=4 bash scripts/run-e2ee-powersync.sh --keep --skip-build

# while iterating — only what changed vs main, or just last failures:
bash scripts/run-e2ee-powersync.sh --keep --skip-build --only-changed=main
bash scripts/run-e2ee-powersync.sh --keep --skip-build --last-failed

# when done:
docker compose -p thunderbolt-e2ee-keep -f powersync-service/docker-compose.yml down --volumes --remove-orphans
```

### CI (`.github/workflows/e2e.yml`)

The `powersync-e2ee` job is **sharded 4 ways** (`--shard=i/4`) and runs **`E2EE_WORKERS=2`** in each shard. The harness boots in under a minute, so nearly all of a shard's time is tests, and with one worker each shard took 5–7 min. The suite throws false failures under load, so CI stops at 2 workers on its 4-vCPU runners; drop back to 1 if shards start flaking. `--skip-build` is deliberately **not** used in CI: each shard is a fresh parallel runner, so a per-shard build overlaps rather than stacks.
