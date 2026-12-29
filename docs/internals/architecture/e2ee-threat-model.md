# E2EE Threat Model

The adversaries our end-to-end encryption is meant to withstand, the security claims it makes, and
the v1 weaknesses v2 exists to close. Written for **security review** — for how the system works, see
[e2e-encryption.md](e2e-encryption.md).

This is the single source of truth for every security-review surface: the red-team passes, the
security dimension in `thunder-deep-review`, and the attack specs in `e2e/e2ee/`. Keep the C-ids and
A-ids stable — findings, tests, and Linear issues cite them.

## Adversaries

| #   | Adversary                               | Capabilities                                                                                                                                                                                                                                                   |
| --- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | Honest-but-curious server               | Reads every table, request, response, ciphertext, envelope, and metadata row. Passive only.                                                                                                                                                                    |
| A2  | Malicious / compelled / breached server | A1, plus arbitrary responses: lies about metadata (`scheme_version`, `kdf_salt`, `key_version`, org-escrow public key), reorders, replays, withholds, forges or drops envelopes, restores an older DB snapshot. **The adversary the headline claim is about.** |
| A3  | Network attacker                        | MITM under TLS-stripping / compromised-CA assumptions; replay and reorder.                                                                                                                                                                                     |
| A4  | Revoked device                          | Held full trust once; still holds whatever it cached locally. Assume worst case: a still-valid stolen session.                                                                                                                                                 |
| A5  | Stolen live session                     | Valid auth token, no AK, no DEK, no device private keys. Can call every endpoint.                                                                                                                                                                              |
| A6  | Same-origin script                      | XSS or hostile extension running in the app origin. Reaches IndexedDB, `BroadcastChannel`, the SharedWorker, and the API.                                                                                                                                      |
| A7  | Another tenant                          | Own valid account. Tries to touch another user's rows, envelopes, nonces, keyring, or escrow row.                                                                                                                                                              |
| A8  | Malicious operator                      | Holds the org-escrow private key. Since THU-866 substituting the _public_ key needs control of the client **release** — the wrap target is the build's own pin — not just `ORG_ESCROW_ENABLED` and the server env.                                             |
| A9  | Harvest-now-decrypt-later               | Records everything today, gets a cryptographically-relevant quantum computer later.                                                                                                                                                                            |
| A10 | Stale / offline / downgraded client     | Old app version, or offline across a migration, rotation, or revocation — including a client an attacker _forces_ into that state.                                                                                                                             |

## Claims

Each is asserted by the design or by [e2e-encryption.md](e2e-encryption.md). Each is a hypothesis to
falsify, not a fact.

- **C1 — Zero-knowledge server.** The server never obtains plaintext or any key that yields it, even
  when malicious or compelled. No client path uploads plaintext into an encrypted column; no
  fail-open in the codec, upload encoder, or sync middleware; no plaintext in logs, error payloads,
  or telemetry. The set of columns this covers is `encryptedColumnsMap`, and membership is the whole
  claim: a synced table with user-authored text and no map entry is not protected at all, which is
  how THU-870 shipped — `agents` was synced from `backend/drizzle/0018_colorful_lorna_dane.sql`
  onward while absent from the map, so every custom agent's `name`/`url`/`description` sat in
  Postgres in cleartext with no adversary action. Closed by adding `agents:
['name','url','description']`; `agents` was already synced, so no sync-rule change was needed. Two
  residuals. (1) **The fix was forward-only until THU-874's companion migration.** No general
  re-encryption pass exists, but the one real back catalogue — `agents` rows written while the
  table was synced and unmapped — is now re-saved through the encrypting upload path by the
  `reencrypt-agents` data migration (delete+reinsert, because a same-value UPDATE diffs to an empty
  patch and never changes the server copy). The migration marks the account done via a synced
  setting, and deliberately does NOT mark it when it finds zero local rows: a fresh device whose
  downloads were quarantined is indistinguishable from an agentless account, so it retries each
  launch and converges when any data-holding device runs it. Residual within the residual: an
  account whose plaintext agents rows survive on NO device keeps them server-side, invisible to
  newly-enrolled devices, until such a device appears. The permanently-AAD-free `"v1"` slot
  concession stands unchanged. (2) **Membership is unenforced by anything but a test.**
  `attacks/synced-table-coverage.spec.ts` is now the standing drift guard (green, untagged) and
  fails when a synced table with user-authored text has no map entry; `scanServerForPlaintext`
  cannot catch it, because it only scans MAPPED columns and so never looks at an unmapped table —
  which is precisely why the drift went unnoticed.

  **The download side is now map-aware (THU-874).** Until it was, a server could inject plaintext
  into a mapped column and have the client persist it verbatim — for `models.url` (with
  `provider: 'custom'`) that shipped the full decrypted prompt and, through the `models_secrets`
  row-id join, the user's BYOK API key to an attacker endpoint, all while the Private badge stayed
  green; for `agents.url` it was endpoint substitution for both transports, so C1 and the
  integrity half of this claim closed together rather than separately. Closed in
  `EncryptionMiddleware`: on a device holding an Account Key (a client-local fact — gating on the
  server-supplied `scheme_version` would let A2 switch the guard off, the config-flag-downgrade
  shape), a PUT carrying a non-`__enc:` value in a mapped column is flipped to a MOVE op — op_id
  and checksum consumed, nothing written, so a mutated row keeps its previous good value and an
  injected row never lands. Legacy `__enc:` v1 values stay accepted (dual-read), decryption stays
  map-blind (stale bundles still decode columns they do not know), nothing is ever nulled
  (`models.name`/`url` are NOT NULL, and a nulled cell riding a later upload wedges the CRUD
  queue). Gated by `attacks/models-plaintext-injection.spec.ts` (green, untagged) and the
  quarantine suite in `EncryptionMiddleware.test.ts`. Residuals: A2 deleting rows — or
  delete-and-reinserting them as plaintext, since the reinsert is quarantined — hides data, a DoS
  the row owner has anyway, never a disclosure; a stale bundle whose map predates a column fails
  open for that column until the app updates; the injected value itself stays in Postgres,
  refused rather than rewritten; and `devices` is exempt from the quarantine outright — its rows
  are inserted by the backend at registration with the plaintext name a keyless device sent, a
  structural plaintext writer — so a server-rewritten `devices.name` (a display label, no routing
  or content payoff) is accepted. The quarantine cannot refuse a validly encrypted `models.url`
  from a still-trusted device, so `models_secrets` also stores the provider and URL each key was
  saved for, and the join returns the key only while the row still has them. Keys saved by an
  older version are bound when the database opens, before sync connects. A trusted device can
  still point a model somewhere new and receive the next prompt sent to it, but this device's BYOK
  key stays behind. RULE for future schema work: adding a column or table to
  `encryptedColumnsMap` while plaintext rows for it already exist server-side requires a
  re-encryption migration in the same change (the `reencrypt-agents` shape), or established
  accounts' history is quarantined on every device enrolled afterwards.

  **A bare canary 404 is not proof of "no E2EE".** The connector used to read
  `GET /encryption/canary` 404 as "this account never enabled E2EE" and open the sync stream and the
  upload path for a device holding no AK, so a server forging that one answer made a keyless device
  upload its queued plaintext (encrypted-column values, `settings.value` included) and, in a race
  with the toggle hook's mount-time check that then switched sync off again (since removed), accept an
  injected plaintext row. The backend rejects plaintext only on a scheme-2 account, so on a
  not-yet-migrated v1 device (legacy CK, no v2 keys) it accepted the upload outright. Both gates now
  decide from local key material alone and never consult the server's account state, and
  `PowerSyncDatabaseImpl.connectToSyncNow` does not open the stream at all for a keyless device; the probe that
  remains on a keyless device (once per refused connect for a device keyless at connect time, and on each
  credentials retry of a connector whose AK vanished mid-session) exists only to surface an expired or
  revoked session. Gates: `e2e/e2ee/attacks/canary-404-*.spec.ts` (green, untagged). Scope: this
  covers the connect and upload decisions. The setup wizard's own read of the account's encryption
  metadata is unchanged, so a forged 404 there still routes a device to first-device setup.
  Residuals: the codec's `encodeWithoutKeys` plaintext passthrough and the unarmed download
  quarantine on a keyless device are still fail-open defaults. They are unreachable for a device that
  is keyless at connect time, but a device whose AK vanishes mid-session keeps its open stream until
  the next token fetch withholds credentials, a window bounded by the sync token's lifetime
  (`POWERSYNC_TOKEN_EXPIRY_SECONDS`, 300 seconds by default and set by the operator). Closing the
  stream on key loss and removing the defaults are left for a separate change.

- **C2 — Server cannot induce key disclosure.** No server-controlled input (metadata, keyring rows,
  `kdf_salt`, `key_version`, `scheme_version`, challenge nonces) steers a client into wrapping,
  sending, or deriving a key the server can open. The org-escrow public key left this list in
  THU-866: it is no longer a server-supplied input at all, because the wrap target comes from the
  build's own pin (see C11).

  The **AK envelope** was the sharpest violation, and it was FALSE until THU-869. `wrapAK` needs
  only a device's PUBLIC ECDH + ML-KEM keys, which the server stores, so the envelope is
  **anonymous**: A2 mints an Account Key of its own, wraps it to the victim's own public keys, and
  the device unwraps it with its own private keys with no way to tell the sender changed. Every
  write after that is sealed under a server-held key — and, because those writes are under a DEK
  absent from the honest keyring, they are lost to the user once the attack stops. A2 triggered the
  adoption at will: bump `key_version`, serve one unopenable ciphertext, or return any 4xx from
  `POST /encryption/rotate`. Reachable against an established, fully trusted device.

  The guard that existed was not one. `keyringUnwrapsUnderLocalAK` is a **currency** probe — it
  cannot authenticate anything, because on the `refreshAK` path the stored AK had already been
  replaced before it ran, and on the staging path _failing_ it is what triggers the adoption. Its
  outcome was attacker-chosen either way.

  Now enforced by a **device-local witness to DEK `"0"`'s key material** (`keyring-anchor.ts`): a
  fixed-plaintext AES-GCM sample under DEK `"0"`, minted once from purely local state and never
  rewritten. A candidate AK is adopted only if it unwraps the **served** DEK `"0"` row into material
  that opens that sample. This rests on DEK `"0"`'s material being immutable for the life of a v2
  account — minted once at bootstrap or upgrade, re-wrapped (never re-minted) by every rotation —
  which is exactly why the witness is a ciphertext UNDER the key rather than a copy of its
  wrapping: a wrapping legitimately changes on every rotation, so it could never be written once,
  and when this was designed a server could relabel one blob as another `key_id` to repoint a
  witness that tracked wrappings (dead since THU-893's wrap AAD, but the write-once rule never
  rested on it). On refusal nothing is persisted: the device keeps the keys it
  had, keeps working, and recovers by itself when an openable envelope is served. The same change
  closed a follower TOCTOU — `followToV2` verified one keyring and persisted a re-fetched one, via a
  call that could itself adopt a fresh AK and un-set the AK just verified.

  **Approval recipient binding.** Before wrapping the AK, an approver
  confirms the pending device's account/id/P-256/ML-KEM tuple, by default with a
  2-digit (00 to 99) commit-then-reveal code and as a fallback with the full 256-bit
  fingerprint. The pending device commits to its random reveal before it sees the
  approver's challenge, so A2 substituting the tuple makes the two codes agree
  once in 100 per attempt, with nothing to grind offline (see the residual below); `approveDevice`
  re-verifies the commitment and the code from the dialog's snapshot before any
  key work. The dialog snapshots that tuple, so a changed row cannot retarget
  the wrap. An honest backend also verifies the submitted attestation against the
  locked target row. This backend check is race defense: A2 can replace its stored
  metadata and verification key, so it cannot establish the malicious-server boundary.
  First receivers check their local recipient tuple before any key-state writes.
  The pre-wrap comparison is the disclosure control; receiver verification cannot
  protect an AK already disclosed. The substitution case in `multi-device.spec.ts`,
  `attacks/approval-code-substitution.spec.ts` (A2 with a self-consistent forged
  session), and focused code, fingerprint, service and upgrade tests guard these paths.

  **Residuals.** (1) A device's FIRST account-key adoption remains trust-on-first-use:
  it has no previous witness to the account's key material. Fingerprint verification
  binds the recipient, not an anonymous AK supplied by the server. At phrase recovery
  the AK is wrapped _to_ the recovery slot's public halves, which the server stores,
  so it can wrap its own AK to them. A server-supplied AK/canary can also produce a
  self-consistent recipient attestation. Authenticating the account key itself needs
  an additional independent trust root. For phrase recovery the phrase is now that
  root (the continuity seal, see C9), and so is a sealed passkey. Approval, unlock
  through a legacy passkey slot, and recovery with a phrase minted before the seal
  remain trust-on-first-use, and the latter two mark the device unverified. (2) **Rollback passes the witness by construction** — an old
  honest envelope with its matching old keyring verifies, because DEK `"0"` is immutable. The
  replayed set includes the canary, `signing_public_key` and `key_version`, so on the witness alone
  the device would be returned wholesale to an epoch a revoked device holds, defeating C5.

  What closes the passive replay: the envelope now seals an epoch counter next to the AK (`0x03`),
  and the device stores that epoch and the sealed primary pointer with its AK, in one transaction.
  It refuses an envelope that seals an older epoch (or none, once it holds a versioned AK) or a
  lower pointer. Minted key_ids only grow on an honest keyring, and the pointer has been sealed
  since `0x02`. A replay carries its own old sealed values, and the served `key_version` is never
  a floor. DEK rows from an older epoch do not unwrap under the adopted AK, because every DEK that
  opens under it was wrapped by a holder of that AK with its `key_id` bound in (`dekWrapAAD`).

  Still open: a new device trusts the first envelope it is served. Until a device holds a
  versioned AK, it can be returned across an AK-only rotation such as a phrase change. And the
  floors order epochs without proving ancestry. Any holder of an older AK can seal an authentic
  envelope at the same or a higher epoch with a higher pointer, and the witness accepts it. A
  revoked device is such a holder and needs no partition: with A2 serving it the pre-revocation
  state and accepting its rotation, the stock client mints a new primary DEK and seals the epoch
  the surviving devices already hold, and they adopt a primary the revoked device minted (A2 with
  A4, **C5 defeated**). A modified client can seal any higher epoch. A device A2 partitions on an
  old epoch can do the same and leave out a device revoked elsewhere. Closing this needs
  authenticated epoch ancestry (THU-890).

  Gated by the `epoch replay` service tests, the loopback page-load test in
  `key-request-responder.test.ts` and `attacks/epoch-replay.spec.ts`.

  (3) A refusing device keeps writing under its stale primary,
  which after a revocation-driven rotation is a DEK the revoked device holds — confidential against
  A2, **not** against A4. Failing `encode` closed instead would wall a legitimate user on a signal
  they cannot see. (4) **Ending an attack is what wedges the device**: pre-fix a device self-healed
  once A2 stopped lying, whereas a device whose witness was minted inside the attack window can
  never clear the check. Signing out clears it, at the cost of a re-approval; the phrase-recovery
  path skips the witness for exactly this reason. It is not exempt from the epoch floors (residual
  2), so a device holding an inflated floor, such as one it adopted on first use, is cleared only
  by signing out. (5) A2 **withholding** an openable envelope is a DoS —
  degradation, not disclosure, same shape as C9's first residual. (6) The immutability this rests on
  is enforced at **no layer**: `assertRotateKeyCoverage` validates key_id sets, not key material,
  because the server holds no AK. A keyring compaction that drops `"0"`, a v3 that re-mints it, or a
  re-key must each delete the witness in the same change or every established device on the account
  refuses every future AK. Gated by `attacks/inbound-envelope-adoption.spec.ts` (green, untagged);
  the no-wedge property is gated by `rotation.spec.ts`'s surviving-third-device case.

- **C3 — Ciphertext integrity and placement.** AAD (`table ‖ column ‖ row_id ‖ key_id`) prevents a
  malicious server from moving, swapping, or replaying ciphertext into a different cell. Covers
  cross-cell, cross-table, cross-row, and same-cell rollback to an older ciphertext (note: the AAD
  carries no version or timestamp). **Cross-account is NOT covered by the AAD** — this claim listed
  it until 2026-09-12, and that was an overclaim. `encodeAAD` (`shared/e2ee-types.ts:204`) has no
  account component, the reconciled defaults ship hardcoded row ids (`tasks`, `skills`, `models`,
  `prompts` and `model_profiles` are each fixed-id _and_ in `encryptedColumnsMap`), and every synced
  table is keyed `(id, user_id)` so the same id exists once per account — so on those rows the AAD
  is byte-identical across accounts. Cross-account separation is therefore **cryptographic**
  (per-account DEK material), not contextual: relocation discloses only where the destination
  resolves the _same_ key material, and across accounts it never does — `decrypt` fails on the auth
  tag before the AAD is ever consulted. The precondition this now rests on is that **no DEK material
  is ever shared between two accounts**, and it holds structurally rather than by convention. (1)
  Shared/workspace DEKs are foreclosed by the mint grammar (`keyIdPattern`,
  `shared/e2ee-types.ts:61`; the server rejects anything outside it — see C15), so reintroducing one
  is a wire-format change rather than a comment someone implements. (2) A2 never holds another
  account's AK in openable form: only wrappings to that account's own device public keys, plus the
  org-escrow envelope, which is C11's deliberate operator concession. (3) A `user_id` never changes
  under a live account — `onLinkAccount` (`backend/src/auth/auth.ts:641`) deletes the anonymous user
  outright, so no ciphertext survives an id change. Any change to (1) or (2) invalidates this claim
  and must revisit the AAD. **Adding the account id to the AAD was considered and rejected**
  (THU-891, cancelled): it closes nothing reachable, and against the one path that _is_ reachable —
  the residual below — it is either inert or harmful. `codec.decode` runs in the SharedWorker, which
  has no localStorage, so the id would have to come from state staged _with the keys_, and in that
  scenario the staged id is the stale account's and matches the relocated ciphertext anyway;
  sourcing it from the session instead auth-tag-fails every row at once whenever the session cache
  is cleared (401) while the keys are deliberately kept, and `codec.decode` fails **open** to the
  raw `__enc:v2:…` string (`src/db/encryption/codec.ts:388`), so the app would fill with unreadable
  values and raise nothing. Residual: a **failed local wipe** leaves the one reachable cross-account
  read. `handleFullWipe` throwing is logged-and-continued by `clearLocalData`
  (`src/lib/cleanup.ts:55`), so a device signed in as B can still hold A's AK and A's staged DEKs.
  C2's witness correctly refuses the inbound AK (`material-mismatch`), but a refusal leaves local
  key state as A's, so rows A2 pushes into B's sync stream under their original ids decrypt and
  render. Narrow — it needs an IndexedDB wipe failure, a second account in the same browser, and a
  hostile server — and the refusal makes the common case a loud wedge rather than silent confusion.
  The fix is account-scoped key storage or a fail-closed wipe, not the AAD.
- **C4 — No v1 downgrade.** A v2 client never writes v1 (no-AAD) format and cannot be steered back
  into doing so — not by a server reporting `scheme_version: 1`, not by a `key_id` of `"v1"` on a
  write path. The `"v1"` slot is never usable as an AAD-free oracle over v2 data. The second clause
  was FALSE until THU-876: `primary_key_id` is server-supplied and was stored verbatim, so one
  rewritten metadata field sealed every new write on a migrated account under the decrypt-only
  legacy CK — well-formed, AAD-bound `__enc:v2:v1:…`, so **key reuse rather than a format
  downgrade**, but outside the hierarchy revocation controls (chained with THU-877, where A2 also
  chooses that key, it breaks **C1** outright). It is now enforced by the mint grammar
  (`isMintableKeyId`, which excludes `legacyKeyId` by construction — see C15) at three points: the
  pointer is refused where a server response enters (`applyKeyring` keeps the primary already in
  force; the upload path defers the batch), refused where it would become durable
  (`storePrimaryKeyId`), and refused at the point of use (`codec.encode` fails closed). The last is
  what makes a _transient_ in-origin compromise (A6) non-persistent: the pointer lives in IndexedDB,
  so one write around the API would otherwise steer every future write for the life of the device.

  The grammar constrains the LABEL, not the key behind it, and that gap was its own attack
  (THU-893): A2 served the account's own genuine `"v1"` blob a second time under `key_id "1"` and
  pointed the primary at the copy. Every gate above passed — the pointer is grammar-valid, the blob
  is authentically wrapped under the real AK, and the AK is untouched so C2's witness never fires —
  because AES-KW bound no `key_id` into a wrapped blob, so nothing tied the label a row was served
  under to the label its key was created under. Every new write became well-formed, AAD-bound
  `__enc:v2:1:…` sealed under the legacy CK: revocation-exempt, never rotated, and openable by any
  v1-era device or pre-migration recovery phrase. Closed at the cipher layer: `wrapDEK` is AES-GCM
  with the `key_id` bound as AAD (`dekWrapAAD`), and `unwrapDEK` builds the AAD from the id the
  client is RESOLVING, so a relabelled blob — this one or any other — fails the auth tag on every
  device, with no local state and nothing for the server to withhold. (An interim design compared
  the primary DEK's material against the legacy CK; it needed an anchor to compare against, and A2
  disarmed it on post-migration devices by withholding the `"v1"` slot. The AAD has no anchor.)
  The pointer naming an unopenable row is still ADOPTED — it is grammar-valid — and the failure
  lands at `codec.encode`, which fails closed and retries the upload. Under an active A2 that is a
  write outage, accepted deliberately: A2 can always cause one, and refusing to move off a stale
  key instead would keep writes on exactly the DEK a revoked device copied (C5). Gated by
  `attacks/relabelled-v1-primary.spec.ts` (green, untagged) and the unit relabel tests in
  `src/crypto/primitives.test.ts`.

  Residual: the pointer is unauthenticated server data, so a **grammar-valid** rollback is still
  open — A2 reporting `"0"` on an account that rotated to `"1"` puts new writes back under a DEK a
  revoked device copied while trusted. Same shape as C5's guarantee, different label. Nothing the
  client holds can settle it: the canary, the one artifact a server cannot forge, is sealed under the
  AK (THU-872), and a pointer rollback leaves the AK untouched — so the canary opens exactly as it
  should and attests nothing about which DEK is primary.
  THU-893's wrap AAD does not reach it — nothing is mislabelled in a rollback; the row is genuine
  under its own honest name. What the AAD settles is the `key_id → material` half: a signed pointer
  can no longer be satisfied by an honest-looking relabel, so what remains for THU-890 is
  FRESHNESS — an attestation that proves the pointer is current, not merely well-formed, minus a
  monotonic local guard's blind spot (a freshly enrolled device has no baseline). Since this
  residual was written, the pointer has been sealed in the AK envelope (`0x02`, THU-890), and a
  device now also refuses an envelope whose sealed pointer is lower than the one in force (see C2
  residual 2). That closes the rollback to a lower pointer on an established device. Two gaps
  remain: the freshly enrolled device's blind spot, and a holder of an older AK sealing an equal
  or higher pointer (C2 residual 2).

- **C5 — Revocation is cryptographic.** After `revokeDeviceAndRotate`, the removed device cannot
  read new data, cannot obtain the new AK or primary DEK, **and cannot authorize any further trust
  operation.** Note the coupling: the ECDSA signing keypair is derived from the canary, which since
  THU-872 is sealed under the **AK** rather than under DEK `"0"` — so the removed device loses the
  signing identity the moment the AK rotation lands, and not a step before it. The third clause
  nonetheless rests on device–session binding rather than on the proof (THU-873), for two reasons the
  re-anchor does not touch. First, a proof shows _account_ key possession, so only `session.deviceId`
  establishes _which_ device is calling. Second, revoke and AK rotation are separate steps: between
  them the removed device still holds the current AK and canary, which is exactly the state
  `LockoutIncompleteError` reports and the finish-lockout path exists to close. A revoked device can
  rebind only as itself, and that row is revoked. Revocation also has to SURVIVE a hostile keyring:
  one unopenable `wrapped_keys` row used to throw the whole AK rotation, so a single planted row
  voided the cryptographic half of every future revocation, permanently (THU-871 — see C15).
  Against A2 working with the removed device, the rotation alone is not enough: the removed device
  still holds the pre-revocation AK and can seal an envelope the epoch floors accept (C2 residual 2).
- **C6 — Challenge-response is not replayable or confusable.** Nonces are single-use, expiring, and
  bound to user, device, and operation (approve / deny / revoke / rotate / recover / node-id). No
  cross-operation confusion, no cross-device reuse, no TOCTOU between issue and consume, no endpoint
  missing the gate. The bound device is **server-resolved** from `session.deviceId`, not asserted by
  the caller's `X-Device-ID` header (THU-873); the `bind` nonce that establishes that binding is
  disjoint from the signable operations and is only ever returned sealed to the device's public key,
  so it can be neither minted in cleartext nor replayed as a proof.
- **C7 — Migration is atomic and lossless.** Exactly one migrator wins the CAS; a 409 loser degrades
  cleanly; nothing is persisted locally before HTTP 200; the recovery phrase is shown only on 200. A
  hostile flip from a stolen session alone is a recoverable DoS — never plaintext exposure or data
  loss. A session plus the leaked v1 canary secret plus the account's inbox can do worse; see the
  C8 residual.
  **Lossless now also holds against A2 (THU-877).** The migrator used to absorb the legacy CK from
  its v1 envelope having checked it only against the server-supplied canary — and A2 authors both,
  so a self-consistent forged pair passed and sealed every pre-migration row under a key nobody
  holds. The offered CK is now verified against material A2 does not author, and the migration
  **fails closed** rather than absorbing an unverifiable key: first against a real legacy row
  already on the device (a CK that decrypts it _is_ the CK), and when none has synced, against the
  CK this device kept from v1. That retained copy can only ever be a _comparator_ — v1 stored it
  non-extractable, so `crypto.subtle.wrapKey` cannot put it in the keyring — which is why the secure
  outcome is a refused migration rather than a repaired one: the account stays on v1 with its
  ciphertext intact and retries once the server serves the genuine envelope. **Residual:** a device
  with neither anchor (a fresh device enrolled against a v1 account, where sync has not yet run)
  still absorbs a forged envelope; siblings reject the poisoned keyring in `followToV2`, so it
  cannot spread past that device. A second, narrower residual: with no synced row, a previous
  account's leftover CK on the same browser (a wipe that threw and was logged-and-continued) fails
  the comparison and blocks the migration loudly — preferred over poisoning the keyring for every
  device on the account.
  **Migration recipients.** The only device envelope is for the migrator's local keys.
  The recovery slot and any pinned organizational escrow key also receive wrapped
  copies of the new account key.
  Under the existing advisory lock, the backend removes obsolete envelopes for all
  non-revoked normal app siblings, including pending
  and denied siblings. Only trusted siblings are demoted and lose node bindings;
  pending/denied row state and CLI/bridge/revoked rows remain unchanged. Every change
  rolls back together on failure. The migrator shows a new recovery phrase, replacing
  the previous one. Siblings regain access through verified approval, that new phrase
  or a passkey enrolled for sync. The migrator is normally a trusted device; a pending
  device recovering with the v1 phrase may migrate too, under the step-up gate in C8; then its
  regular siblings end untrusted and not pending, so it is never prompted to approve the lost one.
- **C8 — Possession proof binds only a caller who never saw the secret.** `hash(canarySecret) ==
canary_secret_hash` stops an adversary that cannot rewrite the DB and never saw the v1 canary
  secret — a stolen session (A5) with no v1-era traffic or device to draw on. It is not proof of
  the CK (see below). It does **not** bind against A2, who
  authors `canary_secret_hash` and can forge a self-consistent `(secret, hash, canary)` triple. That
  concession stands, but it is no longer sufficient for the attack: since THU-877 the migrator
  additionally verifies the offered CK against material A2 does not author and refuses it otherwise,
  so a forged triple yields a refused migration rather than an orphaned account (see C7). Same scope
  for the follower-side continuity check. (A9 was listed here in error — it has no DB-write power.)
  **The proof is replayable, so it never trusts a device on its own.** The canary secret is static
  and every v1 client sent it in plain on approve, deny, revoke and node-id requests: anyone who
  ever saw it (request logs, a v1-era device, a script in a v1 client) can present it without the
  CK. A trusted device needs nothing more. A pending device may also migrate, which is recovery with
  the v1 phrase (BIP-39 of the raw CK), meant for when no CK-holding device is left (the server does
  not check that). For that caller `/encryption/upgrade` checks the proof first, then an emailed
  step-up code of its own action (`v1-phrase-recovery`, whose email says a new device will get
  access), before any write; the code is consumed on commit and the caller is trusted in the same
  transaction. The client opens the v1 canary with the phrase locally before asking for a code.
  **Residual:** someone holding the secret (or the CK), a session and the account's inbox can still
  migrate a not-yet-migrated v1 account from a device they control — demoting its trusted app
  devices, owning the new phrase and, without the CK, planting a bogus `"v1"` slot that leaves the
  legacy rows unreadable. That needs inbox control, which already allows deleting the account, and
  the security emails that follow (upgrade + recovery phrase used) go to that same inbox, so they
  are no defence here. Bridge devices keep their trust and stay dialable. Separately, a holder of
  the secret and a session can request fresh codes and spend the three attempts on each, so the
  owner's v1-phrase recovery can be stalled; with no trusted device left, nothing denies that
  device. A session without the secret can do neither: the code request checks the proof too, so it
  cannot email the owner a recovery code or replace theirs. Gated by
  `attacks/v1-upgrade-canary-replay.spec.ts` and the gate matrix in
  `backend/src/api/encryption-v2.test.ts`.
  This concession is also why the canary cannot serve as C2's anchor for an inbound Account Key:
  verifying a server-served canary under a server-served DEK, reached through a server-served AK, is
  the same tautology one level up. Hence the separate device-local witness there.
- **C9 — Recovery-phrase path is sound.** 256-bit CSPRNG entropy; PBKDF2-SHA512 600k with a
  per-account salt; the derived public half is checked against the stored one before use; a wrong
  server-supplied `kdf_salt` or public key fails cleanly rather than downgrading or leaking. Recovery-
  slot re-anchoring (which needs only the public half) cannot be abused for takeover: the anchor
  carries a **recovery attestation** (THU-865) signed with the epoch's canary-derived signing key, and
  a rotating device verifies it against a key it derives from its OWN keyring before wrapping. A2
  cannot forge that signature — it does not hold the AK, so it cannot open the canary and cannot
  learn the seed the signing key derives from — and a missing or bad attestation fails closed, so a
  substituted anchor aborts the rotation instead of escrowing the next AK. Gated by
  `attacks/recovery-slot-substitution.spec.ts` (green, untagged).
  **Four residuals, one since closed.** (1) A2 can _withhold_ the attestation and thereby block AK
  rotation — degradation, not takeover, same shape as THU-871. (2) **CLOSED (THU-872).** The signing
  key derives from the canary, which used to be anchored to DEK `"0"` — retained forever and still
  held by a revoked device, so that device re-derived every future signing key and A2 colluding with
  it could forge an attestation. The canary is now sealed under the AK, which no revocation leaves
  behind; gated permanently by `attacks/revoked-device-signing-key.spec.ts` (green, tag retired).
  (3) `revokeDeviceAndRotate` verifies the anchor only at its third step, so under (1) the revoke and
  DEK rotation commit while the AK never rotates — pre-flighting the check is follow-up.
  (4) **The verifying key is only as trustworthy as the AK it derives through.** "A key it derives
  from its OWN keyring" means AK → canary → signing key, and until THU-869 the AK itself
  was adoptable from a server-minted envelope — so A2 substituted the AK and thereby owned the key
  that verifies the attestation, with no collusion needed. Closed for an **established** device,
  which now refuses an AK that cannot reproduce its DEK `"0"` witness (see C2). NOT closed for a
  freshly enrolled one, whose first adoption is trust-on-first-use: there, this claim still rests on
  the server not having substituted the AK at enrolment.

  **Forced-wipe recovery substitution (closed).** A2 could turn an established device into a fresh
  one: it minted its own AK, DEK `"0"`, canary and signing key, wrapped the AK to the real recovery
  public keys, signed a matching attestation with its own canary key, and revoked the device. The
  client answered `403 DEVICE_DISCONNECTED` by wiping its keys and its DEK `"0"` witness. On the
  next sign-in the victim's correct phrase opened the forged envelope, the device self-approved, and
  its next write was sealed under a DEK A2 held. Closed by the **recovery continuity seal**: every
  phrase mint stores a sample encrypted under DEK `"0"` plus an HMAC over it keyed by the phrase,
  and recovery refuses (`RecoveryContinuityError`) unless both verify for the DEK `"0"` the opened AK
  unwraps, before anything is trusted or stored. A2 holds neither DEK `"0"` nor the phrase. New
  `kdf_salt`s carry a tag that makes the seal mandatory, and A2 cannot strip it because the salt must
  re-derive the stored public keys from the phrase. Gated by
  `attacks/forced-wipe-recovery-substitution.spec.ts`. **Residuals.** (a) Phrases minted before the
  seal keep trust-on-first-use recovery until the next phrase change. (b) A2 can withhold or corrupt
  the seal and block recovery, a DoS like (1) above. (c) Rollback to an older honest epoch still
  passes, as for the device witness, since DEK `"0"` never changes. (d) A2 colluding with a holder of
  DEK `"0"`'s raw bytes can pair the real DEK `"0"` with a forged AK; the seal binds DEK `"0"`, not
  the AK. (e) Legacy passkey slots and pre-seal phrases stay accepted as trust-on-first-use, with no
  cutoff yet; every device they unlock is marked unverified and fails closed on approving
  devices or CLI sign-ins, enrolling or migrating a passkey, changing the phrase and minting any seal,
  so an adopted server key cannot spread through those actions. Revoking a device or removing a
  passkey still rotates the AK there, and that rotation wraps the new AK to the devices the server
  lists, whose attestations check out only against the canary key this device couldn't verify. A
  server that substituted the keys can add a recipient to that list. It already holds the lineage and
  can wrap it to any pending device itself (residual (1) of C2), so its only gain is reading what
  devices on that substituted lineage write after the rotation. The marker survives until the device
  deletes its keys.
  (f) **Passkey seal.** Sealed passkey slots carry `passkey_continuity` and verify like the phrase,
  with the slot format identified by derivation so it cannot be stripped. A passkey enrolled before
  the seal keeps legacy keys the server already holds, so after its in-place migration A2 can still
  replay the legacy slot to a wiped device; that unlock is unverified, and a trusted device's next
  rotation refuses the stale attestation. (g) The migration warning reads the continuity fields from
  the server, so A2 can hide it; it is a migration aid for an honest backend, and protection starts
  only once a trusted device mints the seal.

  **Scope correction + closure (THU-875).** "Cannot be abused for takeover" was an overclaim: the
  attestation authenticates the ACCOUNT — any keyring holder signs a valid one — not the human. A
  still-trusted attacker (A6 in-origin script, a borrowed unlocked session, a compromised trusted
  device) could run the legitimate change-phrase flow and re-anchor the slot to ITS keys, silently:
  the pending marker is device-local, no other device signals, and every later rotation — including
  the revoke that removed the attacker — faithfully re-anchored to the planted keys. A transient
  origin-level compromise became permanent account takeover. Closed 2026-09-14 by a **server-enforced
  step-up gate plus out-of-band notification**: `POST /encryption/rotate` refuses a body whose
  recovery public keys differ from the stored ones (intent derived from EFFECT, never a client-
  declared mode — the client is the attacker here) unless it carries a fresh emailed code, checked
  against the SESSION's email and consumed only on commit; and every recovery re-anchor and every
  device-gains-access event (approval, recovery-phrase use, bridge registration, bootstrap, upgrade)
  emails the account out-of-band — the one channel an in-origin attacker cannot suppress. Same-key
  rotations are untouched, so revocation stays one-click and silent. The same differ-check closes
  this claim's residual shape from THU-865's follow-ups: differing keys can no longer ride a
  keep-shaped rotation unnoticed. Gated by `attacks/silent-recovery-takeover.spec.ts` (green,
  untagged: the attacker dies at the gate with the anchor unmoved) and the gate matrix in
  `backend/src/api/encryption-v2.test.ts`. **Boundary + residuals:** full device/OS compromise is
  out of scope — the guarantee is that a TRANSIENT, ORIGIN-LEVEL compromise cannot become permanent
  takeover **through the recovery anchor**. The passkey slot is the exception: enrolling it has no
  step-up (see [Known and accepted](#known-and-accepted)). The interim step-up factor is an email
  OTP, defeatable by an attacker who also reads the victim's inbox in the same browser; upgrading it
  to a passkey/PRF assertion is a follow-up, and the notification remains the net beneath the gate
  either way.

- **C10 — Key material at rest.** Non-extractable where it must be; the ML-KEM secret is encrypted at
  rest and its wrapping key is itself non-extractable; `rewrapKeyring`'s temporary extractability is
  never persisted; sign-out leaves no orphaned key.
- **C11 — Escrow does not break C1.** The server holds only the public half, and pinning is what
  carries the weight the claim always needed: the client wraps the AK to the key **its own build
  pins** (`VITE_ORG_ESCROW_PUBLIC_KEY`) — and there is no longer any endpoint serving one, nor an
  escrow key in the server's own config (THU-866).
  No pin means no envelope, so a server that claims escrow is on for a deployment which configured
  none captures nothing; a pin means that key alone, so escrow can be neither redirected nor
  suppressed. That is also what settles "enabling escrow must not silently capture accounts that
  never consented" — escrow now takes a deliberate build artifact, not a server flag. TOFU was never
  an option here: the first fetch _is_ the escrow event, so it would pin the attacker's key. Gated by
  `attacks/org-key-substitution.spec.ts`. The escrow envelope (0x02) uses the same hybrid
  P-256 + ML-KEM-768 seal as the device envelopes, so escrow no longer costs the account its
  post-quantum protection, and the server stores only that shape. The seal binds the user id as
  AAD, so a server cannot move an existing envelope, with its keyring and data, under another
  user id and have the operator open it there. Gated by `attacks/org-escrow-relabel.spec.ts`
  (green, untagged). This binds the escrow envelope only; C3's decision not to put the account id
  in the cell AAD (THU-891) is unchanged.
  **Four residuals.** (1) A build-time pin is a full trust root only where the bundle ships out of
  band — the Tauri desktop/mobile builds. For the **web** build A2 also serves the JS, so it can
  serve a bundle carrying a different pin; what the pin buys there is a change of kind, turning an
  invisible per-request JSON lie into a persistent, cacheable, diffable bundle modification.
  Protection against that code replacement requires an independently obtained, trusted client build.
  (2) A build pinning the wrong key escrows to something the operator cannot open, and nothing
  detects it — the server holds no key to compare against, by design. Catching that would need the
  client to declare its wrap target and the server to hold a key again, trading a silent
  misconfiguration for a restored steering surface; the POC accepts the former.
  (3) The binding proves an envelope belongs to a user id, not to a person. A2 owns the `user`
  table that maps people to ids, and the client seals the id its session reports, so an operator
  who resolves "the person to recover" to an id through the server's records can be handed another
  account's id and will open that account correctly. The operator must take the id from a source
  they trust (the IdP, the person themselves), not from the server.
  (4) Escrow is slow to change algorithm. The envelope and the pin carry a version byte and the
  seal its own HKDF label, so a successor scheme can be added the way 0x02 replaced 0x01. But
  the server cannot re-seal an envelope, so existing ones keep their old scheme until each account
  holder triggers an AK rotation, and an account that never rotates keeps it indefinitely. A new
  operator key, or a new scheme, also needs a client rebuild, because the pin is build-time. If
  ML-KEM-768 or P-256 had to be dropped in a hurry, escrow would wait on both a rebuild and every
  account's next rotation.
- **C12 — Header-based rollout gate on an honest server.** With `MIN_APP_VERSION` set, a gated
  request gets 426 when its `X-App-Version` header is missing, unparseable or below the minimum.
  The value is client-supplied, and A2 can ignore this server policy. The gate applies to all
  non-exempt requests; it does not establish what code a client is running.
- **C13 — Multi-tab / worker key plumbing.** The key-request `BroadcastChannel` and SharedWorker path
  cannot be driven by A6 to exfiltrate keys, stage attacker-supplied keyring material, or fail open
  on an unknown `key_id`.
- **C14 — Authorization on every endpoint.** Every encryption and device route scopes by
  authenticated user and device state (pending / trusted / denied / revoked). No IDOR, no keyring
  material served to untrusted devices, no missing advisory lock that strands a key under an old AK.
  Since THU-873 the _caller_ device is also authenticated rather than asserted: a session acts only
  as the device it proved possession of via the sealed-nonce bind handshake. The sync routes
  (`GET /powersync/token`, `PUT /powersync/upload`) are pinned to the same binding, so a revoked
  device with a surviving unlinked session cannot name a trusted sibling to keep reading or writing
  the stream. Accepted constraint: a client that holds no device keypair (an API-key job, a future
  headless integration) cannot bind and therefore cannot sync — it must enrol as a device.
- **C15 — Keyring integrity and DEK-minting soundness.** A `wrapped_keys` row the account cannot
  open — planted in the DB by A2, or minted by A6 from a trusted device — cannot brick the account.
  Minting a DEK always yields a key the account actually holds: `key_id`s come from a bounded
  canonical grammar (`keyIdPattern`, unpadded decimal ≤ 15 digits) and the allocator claims the
  smallest UNUSED counter, so a planted row can neither alias the id being minted nor push the
  allocation outside the grammar the server enforces; a mint that conflicts aborts its transaction
  instead of being silently discarded; and a mint happens ONLY inside an AK rotation — so it is
  atomic with the
  rotation, is always wrapped under the AK that request installs, and there is no standalone endpoint
  for planting rows. An unopenable row cannot void a rotation either: it is passed through with its
  original wrapping and logged, never dropped (which would strand its data) and never deleted (which
  would turn recoverable corruption into permanent loss on a claim the server cannot verify — the
  slot is what lets a device still holding the relevant AK repair it later).

  The grammar is also the **admissibility** rule for the primary pointer, not only the allocation
  rule: `legacyKeyId` sits outside it precisely so that "which id may be minted" and "which id may
  encrypt new writes" are the same question (THU-876, see C4).

  Residuals: passed-through rows accumulate, so an operator-gated cleanup is still owed; a keyring
  grown past `maxKeyringKeys` rows cannot be re-wrapped in one atomic request, which A2 can still
  reach through direct DB writes; and a revocation whose rotation fails leaves the device revoked but
  not cryptographically locked out until someone finishes the lockout. That last one is no longer
  silent: the server derives the pending set (`GET /encryption/lockout-pending`) so **any** device
  sees it, and `src/settings/devices.tsx` offers a resume action for each — it is gated on that list,
  not on `revokedAt`. What remains is the window itself, not the absence of a way out of it.

## v1 regressions

v2 exists to close these. For each: closed, partially closed, moved, or reintroduced?

| ID      | v1 weakness                                                                             | v2's claimed fix                                                  |
| ------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| THU-429 | `codec.encode()` returned any `__enc:`-prefixed input unencrypted → plaintext to server | encode always encrypts; no prefix bypass; fails **closed**        |
| THU-426 | AES-GCM with no AAD → ciphertext substitution                                           | AAD = `table ‖ column ‖ row_id ‖ key_id` on v2 writes             |
| THU-414 | Recovery mnemonic _was_ the raw CK, no KDF                                              | mnemonic → seed → PBKDF2-SHA512 600k + per-account salt           |
| THU-427 | ML-KEM secret stored as extractable raw bytes                                           | encrypted at rest (self-ECDH → HKDF)                              |
| THU-434 | No master-key rotation; static replayable canary proof                                  | AK + DEK rotation (0 rows re-encrypted); ECDSA challenge-response |
| THU-430 | Revocation without CK-possession proof → E2EE state reset                               | signature-gated revoke + rotation                                 |

**Partial fixes deserve the most attention.** THU-426 is fixed for v2 rows, but the `"v1"` slot is
deliberately AAD-free forever — quantify what that leaves exposed. THU-434's canary is now
load-bearing for _identity_, not just key verification — price that new coupling (see C5).

## Known and accepted

Not findings. Documented trade-offs, listed so review does not relitigate them.

- **Local SQLite is plaintext at rest.** Deferred by design (v2 planning gap G4). In scope to
  quantify under A6 and device theft; out of scope to fix here.
- **The `"v1"` DEK slot is AAD-free, permanently.** Legacy rows carry no AAD and are read in place
  forever; there is no bulk re-upload. Only _new_ exposure through that slot is a finding.
- **Escrow POC non-goals:** no end-user disclosure UI, no backfill for pre-escrow accounts, no
  revocation on disable, no recovery audit trail, no in-app admin decrypt, and no detection of a
  build pinned to the wrong escrow key (THU-866 residual — see C11).
- **Decrypt-failure handling and keys-before-data ordering** are deferred (planning gaps G2/G3);
  PowerSync retries make naive fail-closed poison the sync loop.
- **A chance match of the 2-digit code.** Under A2 a substituted tuple shows the same code on
  both screens once in 100 attempts even for a user who compares carefully. A2 cannot grind it:
  every attempt needs a fresh challenge from the approver and a reveal from the pending device,
  the pending device never restarts an attempt on its own, and the approver stops after three
  unsuccessful attempts per 24 hours (below). The approver counts an attempt before it sends the
  challenge, so A2 cannot see the codes and then refuse the challenge for free. Two digits trade
  the 1 in 10⁶ of a six-digit code for an easier comparison.
- **A careless tap on the approval code.** The approver offers its own code among six. A user
  who taps without comparing picks it one time in six, and that approves the recipient the
  approver snapshotted. Under A2 that is a substituted key tuple. A stolen live session (A5) or a
  revoked device's session (A4) gets there more cheaply: it registers its own pending device and
  runs an honest session, so the approver's real code is among the six. Typing the fingerprint
  has no such path. Bounded, not removed, by three unsuccessful attempts per trusted device per
  24 hours, kept in `localStorage` so neither the server nor the stolen session can reset it. Chosen for lower friction over typing the code;
  lab studies measured more fatal errors for selection than for compare-and-confirm (Uzun,
  Karvonen, Asokan 2007; Kainda, Flechais, Roscoe 2009).
- **Older approvers and a malicious web host.** Updated clients require fingerprint
  verification before approving another device. During migration, the only device
  envelope is wrapped to the migrating device's local keys.
  Both the approver and the new device must run trusted client code. A web host can
  alter either side's JavaScript, including the new device's displayed fingerprint
  and keys. An honest deployment can enforce `MIN_APP_VERSION` on all gated requests
  at the release introducing fingerprint approval; A2 can ignore that gate. Independently distributed
  desktop/mobile bundles provide the stronger boundary. Previously compromised AKs
  remain compromised; this does not repair them.
- **Whoever controls the passkey can unlock the account's data.** The passkey slot is a virtual
  device keyed by the passkey's PRF output, so anyone who can use the passkey — including anyone in
  control of the account at its synced provider (iCloud Keychain, Google Password Manager, a password
  manager) — can unlock sync on a new device. Same trade as Tinfoil and 1Password; the recovery
  phrase and device approval remain as independent ways in.
- **Enrolling a passkey slot has no step-up.** Unlike a recovery-phrase change, a rotation that adds
  the slot needs only the `rotate` proof, so A6 on a trusted device can plant a slot for keys it
  controls and keep receiving the AK through later rotations, revocations included. And it isn't
  reliably visible: the server only checks that the slot names one of the user's passkeys, so a
  planted slot can sit under the user's real passkey and Preferences looks the same. Removing the
  passkey (from a device with sync on) rotates the slot away and mints a new primary DEK, which
  stops future unlocks; any device that already unlocked through the slot must still be revoked.
  A step-up gate is a follow-up.
- **The deployment reads chats on company models.** An org model (one an admin added on a connection, see
  [org-resources.md](org-resources.md)) is called by the backend with the connection's stored key,
  so every turn on one crosses the server in plaintext, request and stream, as on the direct managed
  tier. C1 is about stored rows; a member who picks a company model hands that chat to A1. The org's
  provider keys, skills, models and agents are plaintext server rows outside `encryptedColumnsMap`
  by design, keys included (`org_secret.value`).
- **Sealed org agents still get the chat's project context.** "Sealed" withholds the member's skills
  and MCP servers, not the project: `resolveAcpProjectSection` (`src/chats/chat-instance.ts`) sends
  a project chat's instructions and knowledge to any non-built-in agent. That is context the member
  chose for the chat, not a skill. Only a finding if it reaches an agent outside the chat's project.
- **The relay's org-agent check is bypassable.** The `/v1/proxy/ws` target guard refuses a member
  without a grant only when the target URL matches the agent's spelling; another spelling, a direct
  dial, or another ACP client reaches the agent
  ([acp-agents.md](acp-agents.md#limits)). A grant is UI scoping, not access control; only the
  agent's own auth can refuse.

## Consumers

| Surface               | How it uses this document                                |
| --------------------- | -------------------------------------------------------- |
| Red-team passes       | the `thunder-red-team` skill cites the A-ids and C-ids   |
| `thunder-deep-review` | security dimension loads this file for crypto-path diffs |
| `e2e/e2ee/attacks/*`  | each spec names the claim it defends                     |
