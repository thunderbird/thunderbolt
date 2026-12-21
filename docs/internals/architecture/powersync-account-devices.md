# PowerSync, Account & Device Management

Reference for the sync schema, the `devices` table, and the account/device/encryption routes. See also [delete-account-and-revoke-device.md](delete-account-and-revoke-device.md) (what other devices do on revoke/delete), [multi-device-sync.md](multi-device-sync.md) (pipeline, local-only tables, offline) and [powersync-sync-middleware.md](powersync-sync-middleware.md) (transform middleware, SharedWorker).

---

## 1. PowerSync Overview

Offline-first sync between the backend (PostgreSQL) and clients (SQLite), scoped by `user_id` from the JWT. The backend issues the PowerSync JWTs and applies client uploads (PUT/PATCH/DELETE) to Postgres. Production is self-hosted on Render (`ghcr.io/thunderbird/thunderbolt/thunderbolt-powersync`); local is the Docker stack in `powersync-service/`.

The frontend never hard-codes the PowerSync URL; `/powersync/token` returns it, so URL changes stay transparent.

PowerSync's Postgres storage never compacts parameter history: every write to a row a stream lookup reads (here `devices`) adds a version, and each checkpoint scans them all. To rebuild the storage from scratch, bump `PS_SYNC_CONFIG_VERSION` on the Render `powersync` service and redeploy; it feeds `version_label` in `deploy/config/powersync-config.yaml`. Every device then downloads its data again.

---

## 2. Synced Tables

Every synced table needs a **`user_id`** column: sync rules and the backend scope by it.

### Current Tables

[shared/powersync-tables.ts](../../../shared/powersync-tables.ts): `settings`, `chat_threads`, `chat_messages`, `tasks`, `models`, `provider_connections`, `prompts`, `skills`, `triggers`, `model_profiles`, `devices`, `agents`, `projects`.

`provider_connections` carries reusable provider metadata: provider, display name, optional URL, authentication method, enabled state, timestamps, and ownership. Its `(id, user_id)` primary key allows each account to use the same stable OAuth connection IDs. API keys, access/refresh tokens, and credential bindings remain in a device-local table; the backend has no credential columns or credential sync stream. Names and URLs are encrypted through `encryptedColumnsMap`, as is `models.provider_connection_id`, which selects the connection used for a model.

The model reference is nullable for older clients and has no foreign key: model and connection uploads may arrive independently, and soft-deleting a connection must preserve its models. The frontend resolves only active connections belonging to the account, and accepts local credentials only when their saved provider/auth-method/URL binding still matches the connection metadata.

### Indexes and Foreign Keys

Backend: primary keys and one `user_id` index per table. No composite foreign keys, no active (`WHERE deletedAt IS NULL`) indexes, no foreign-key indexes. The frontend SQLite schema adds whatever local queries need, since that is where queries run. Rationale: [Index Strategy: user_id Only](composite-primary-keys-and-default-data.md#index-strategy-user_id-only).

### Adding a New Synced Table

1. Create the table in both [shared/sync/tables.ts](../../../shared/sync/tables.ts) (SQLite) and [backend/src/db/powersync-schema.ts](../../../backend/src/db/powersync-schema.ts) (PostgreSQL), with `user_id`.
2. Backend schema: add only `index('idx_[table]_user_id').on(table.userId)` ([why](#indexes-and-foreign-keys)).
3. Register in [shared/sync/powersync-schema.ts](../../../shared/sync/powersync-schema.ts) (`drizzleSchema`).
4. Add the name and query keys to `powersyncTableNames` and `powersyncTableToQueryKeys` in [shared/powersync-tables.ts](../../../shared/powersync-tables.ts). The query-key entry only satisfies the map's type; reactivity comes from PowerSync.
5. Update **all three** sync configs so local, preview, prod, and enterprise-k8s stay in parity:

   | Config                                                                                | Used by                                                                 |
   | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
   | [powersync-service/config/config.yaml](../../../powersync-service/config/config.yaml) | local docker-compose                                                    |
   | [deploy/config/powersync-config.yaml](../../../deploy/config/powersync-config.yaml)   | baked into the `thunderbolt-powersync` image: preview (Pulumi) and prod |
   | [deploy/k8s/templates/configmaps.yaml](../../../deploy/k8s/templates/configmaps.yaml) | Helm-rendered config for enterprise k8s                                 |

   In each, add a line under `sync_config.content` to the `queries` of the `user_essentials` stream (latency-sensitive, priority 1) or the `user_data` stream (the rest, priority 2), copying the gate the other lines carry, e.g. `- SELECT * FROM powersync.my_table WHERE user_id IN active_device_account OR (user_id = auth.user_id() AND auth.parameter('device_id') IS NULL)`.

   Never add a table to `device_self`. That stream delivers one row — the requesting device's own — to a device whose other streams revocation has removed, so anything else put there would keep syncing to revoked devices.

6. Run `bun db generate` and confirm `backend/drizzle/meta/_journal.json` gained the entry. Drizzle finds migrations through the journal, so an SQL file without one never runs.

### PR Flow for Adding Tables

Two PRs, to avoid sync rule mismatches.

**PR 1: backend schema, migration and sync rules** (steps 2 and 4-6, plus the `backend/src/db/powersync-schema.ts` half of step 1). Merge, then run the migration. `.github/workflows/images-publish.yml` rebuilds `thunderbolt-powersync` with the new rules baked in. **Roll `beta-powersync` to the new tag first** and check that sync works on beta, then **roll the Render `powersync` service to the new tag** (dashboard > Manual Deploy > Deploy latest reference) before merging PR 2; preview stacks pick it up on their next Pulumi apply.

**PR 2: frontend** (`shared/sync/tables.ts`, step 3, plus DAL, defaults, reconciliation, UI). Merge only after PR 1's image is live. Frontend-first fails silently: the table works locally but never replicates.

Provider connections are an explicitly approved exception to the two-PR procedure: schema, sync rules, and frontend ship together in PR #1511, with brief rollout downtime accepted. Apply backend migration `0043_provider-connections`, then deploy the PowerSync configuration before releasing the new frontend. Deployments updating these services together can temporarily fail connection sync until both backend and PowerSync are ready. Existing model rows retain a null connection reference until the frontend migrates them. Future synced tables still follow the two-PR procedure above.

### Adding Columns to an Existing Synced Table

Every stream query is `SELECT *`, so no sync-config edit is needed, but the column replicates only after the migration runs against the database `powersync` replicates from. Frontend-first leaves it null across devices while local tests pass. One PR is fine (e.g. `devices.node_id`) if the feature tolerates null; still run the migration before relying on it cross-device.

### Removing a Synced Table

Reverse of the add flow, plus one easily missed rule: **move the name from `powersyncTableNames` to `legacyPowerSyncTableNames` in [shared/powersync-tables.ts](../../../shared/powersync-tables.ts) rather than deleting it, and never re-add it.** `backend/src/dal/powersync.ts` builds `legacyTables` from that list so `applyOperation` accepts-and-ignores its upload ops. Without the entry, `PUT /powersync/upload` answers **400** `UPLOAD_OPERATION_FAILED` and PowerSync retries forever, permanently wedging the CRUD queue of any device that queued a write before the drop so it uploads nothing else.

Then drop its line from all three sync-rule configs and remove it from `shared/sync/tables.ts` and `shared/sync/powersync-schema.ts`. Dropping the Postgres table is a separate retention question.

On the legacy list today: `modes` (THU-739) and `project_files`, which never reached production but ran long enough on preview stacks and local branches to leave queued writes behind.

---

## 3. Local Development (PowerSync Docker)

Full steps: [powersync-service/README.md](../../../powersync-service/README.md).

- `make up` from the repo root (or `docker compose up -d` in `powersync-service/`)
- PowerSync API: http://localhost:8080 · Postgres: localhost:5433 (point the backend here so both share one database)
- Backend `.env`: `DATABASE_DRIVER=postgres`, `DATABASE_URL=postgresql://postgres:postgres@localhost:5433/postgres`, plus the vars below
- `powersync-service/config/config.yaml` sync rules must match backend tables. The upload validator (`validTables` in `backend/src/dal/powersync.ts`) derives from `powersyncTableNames` automatically.

```bash
POWERSYNC_URL=http://localhost:8080
POWERSYNC_JWT_SECRET=powersync-dev-secret-change-in-production
POWERSYNC_JWT_KID=powersync-dev
POWERSYNC_TOKEN_EXPIRY_SECONDS=300
```

`POWERSYNC_TOKEN_EXPIRY_SECONDS` defaults to `300`. PowerSync verifies the JWT locally and never
calls back to the backend, so the TTL used to be the entire post-revocation read window.

It no longer is. The data buckets match only while the requesting device's row is unrevoked, and
PowerSync re-resolves that as the `revoked_at` write replicates, so a connected device loses its
buckets — and the rows in them — within replication latency. The TTL now only bounds how long a
device can keep re-establishing a stream.

This still is not a remote wipe: a device that never comes back online never finds out.

The local `config/config.yaml` uses HS256 with the same secret (base64) and kid, so backend-issued tokens are accepted.

---

## 4. Account Deletion

`DELETE /v1/account` hard-deletes the `user` row ([backend/src/dal/users.ts](../../../backend/src/dal/users.ts)); synced tables cascade on `user_id`. A later token request for a session whose user is gone answers **410 Gone** `ACCOUNT_DELETED`, which is how the other devices find out. One of the sanctioned hard deletes (policy in [AGENTS.md](../../../AGENTS.md)); the frontend only triggers it, and the UI and per-device behavior are in [Delete Account](delete-account-and-revoke-device.md#delete-account).

---

## 5. Device Management

### Devices Table

Defined in [backend/src/db/powersync-schema.ts](../../../backend/src/db/powersync-schema.ts), mirrored in [shared/sync/tables.ts](../../../shared/sync/tables.ts) with booleans as SQLite integers and without `app_version` (server-written for operators, never read back).

| Column                           | Meaning                                                                            |
| -------------------------------- | ---------------------------------------------------------------------------------- |
| `id`, `user_id`                  | device id and owner; the `bridge-` and `cli-` id namespaces are server-reserved    |
| `name`, `app_version`            | from `X-Device-Name` and `X-App-Version` on the token request, length-capped       |
| `last_seen`, `created_at`        | `last_seen` refreshed by `touchDevice` at most hourly; `created_at` only on insert |
| `trusted`, `approval_pending`    | drive the approve/deny queue in Settings > Devices                                 |
| `public_key`, `mlkem_public_key` | public keys for envelope wrapping ([e2e-encryption.md](e2e-encryption.md))         |
| `revoked_at`                     | soft revoke; set by the revoke route, never cleared                                |
| `device_type`                    | `normal`, `bridge` or `cli`, one shared revocation lifecycle                       |
| `node_id`, `node_id_attested_at` | iroh P2P identity, written only by the section 6 routes, never by a sync upload    |

**There is no `status` column.** State is three independent fields, so every check spells out the combination:

| State            | Condition                                                             |
| ---------------- | --------------------------------------------------------------------- |
| Pending approval | `trusted = false AND approval_pending = true AND revoked_at IS NULL`  |
| Trusted          | `trusted = true AND revoked_at IS NULL`                               |
| Denied           | `trusted = false AND approval_pending = false AND revoked_at IS NULL` |
| Revoked          | `revoked_at IS NOT NULL`                                              |

Bridge and CLI rows share the shape and lifecycle, so the DAL guards carry the distinction: `setDeviceNodeId` and `denyDevice` exclude `cli` rows, and `getPendingDevices` ([src/dal/devices.ts](../../../src/dal/devices.ts)) offers `normal` and `cli` rows for approval but never `bridge` ones (a null `device_type`, synced before the column shipped, counts as normal). `markDeviceTrusted` and `registerDevice` also accept `cli` rows; the route layer decides who may call them (see [CLI Devices](#cli-devices)). The sync rules gate only on `revoked_at`, so a CLI reset by deny or cancel keeps download until its already-issued token expires (`POWERSYNC_TOKEN_EXPIRY_SECONDS`); the only holder is the CLI that was approved before, which already had the account key.

Trust-sensitive columns are server-managed. `revoked_at`, `trusted`, `approval_pending`, `public_key`, `mlkem_public_key`, `app_version`, `device_type`, `node_id` and `node_id_attested_at` sit in `uploadDenyColumns`, stripped from any `PUT`/`PATCH`; `devices` sits in `uploadDenyDelete`, so a sync `DELETE` is rejected and a row goes only through the section 6 route ([backend/src/dal/powersync.ts](../../../backend/src/dal/powersync.ts), full gate in [powersync-upload-authorization.md](powersync-upload-authorization.md)). How `trusted`, `approval_pending` and `public_key` feed encryption setup and device approval: [e2e-encryption.md](e2e-encryption.md).

Three routes write `node_id` / `node_id_attested_at`: `POST /devices/:deviceId/node-id`, `POST /devices/me/node-id`, and bridge registration (`registerBridgeDevice`). Both node-id routes require a session bound to a device; the attestation route (`POST /devices/:deviceId/node-id`) also requires a signed challenge. App self-enrollment and bridge registration both accept caller-selected NodeIds, but bridge registration accepts an account credential without device binding. `GET /devices/allowlist` therefore lists bridge rows apart, in `bridgeNodeIds`, and CLI bridges use them only for self-revocation, never for automatic peer admission. A CLI from before that split turns account auto-trust off until upgraded. Revoke and deny clear these columns so a removed device stops being dialable.

During a legacy encryption upgrade through `POST /encryption/upgrade`, trusted, non-revoked regular app devices other than the migrator return to pending approval, and their node IDs and attestation timestamps are cleared. When the migrator is a pending device recovering with the v1 phrase, it becomes trusted in the same transaction, and every other non-revoked regular app device ends untrusted and not pending (it asks for approval again when next opened). Other device states remain unchanged.

### Settings > Devices

Device list, pending-approval queue, revoke/remove buttons and pairing-identity dialog: [Settings > Devices Page](delete-account-and-revoke-device.md#settings--devices-page), [revoke flow](delete-account-and-revoke-device.md#revoke-device), routes in section 6.

### CLI Devices

Account-first onboarding, stable `cli-<uuid>` installation; contract in [CLI Device Registration and Logout](#cli-device-registration-and-logout).

- A CLI row is in one of four states, with no extra column:

  | State        | `trusted` | `approval_pending` | keys                  | `revoked_at` |
  | ------------ | --------- | ------------------ | --------------------- | ------------ |
  | Account-only | true      | false              | null                  | null         |
  | Pending      | false     | true               | set                   | null         |
  | Approved     | true      | false              | set, plus an envelope | null         |
  | Revoked      | false     | false              | any                   | set          |

- Only an approved CLI is a PowerSync client: it gets a token and may upload. An account-only or pending CLI is refused with **403** `DEVICE_NOT_TRUSTED`, a revoked one with `DEVICE_DISCONNECTED`. The `cli-` namespace is server-reserved, so a `device_type = 'cli'` row cannot reach these flows under another ID.
- A CLI becomes pending through `POST /devices` from the session bound to its own row (the route refuses a `cli-` id from any other session and never creates a CLI row). It becomes approved only when an app device posts an envelope for it. Approvers are app devices only; a CLI never approves another device.
- Deny and cancel-pending reset a CLI to account-only and delete its envelope, so it can ask again; they never mark it revoked. Keys cleared always means the envelope is gone.
- An account-only CLI counts toward the account's device cap and a pending one does not, so approving a pending CLI can leave the account one over the cap. This is accepted.
- A session binding to a CLI row for the first time (`PUT /devices/cli` from a session not yet bound to it) must prove key possession when the row holds keys: it sends `X-Device-Bind-Nonce`, the opened `GET /devices/me/bind-challenge` nonce, or gets 409 `DEVICE_KEY_PROOF_REQUIRED` and nothing changes. An account-only row binds freely, but enrolling keys on it (`POST /devices`) signs out every other session bound to that row, so a session that bound early does not survive enrolment. A conflicting upsert only updates name, last seen and app version.
- An approved CLI is a rotation recipient like any other trusted device. `/encryption/rotate` and `/encryption/step-up/request` require an app device, never a CLI.
- Provider profiles, model selection, account tokens and confidential cache material stay in the CLI's local state root and never sync.
- A trusted web device can revoke a CLI device from the regular list; the revoked CLI loses the bound session and must log in through the web again. The CLI wipes its keys, sign-in, local database (`db/`) and `sync.json` and exits on a 410, a 403 `DEVICE_DISCONNECTED`, a `revoked_at` seen on its own `devices` row, or a 401 that the `get-session` probe confirms is a revocation, and only forgets its keys when the CLI moves to a new `cli-` id: `DEVICE_ID_TAKEN`, a failed key proof, or a `/login` that mints an id. A `/login` that reuses the id keeps them and proves it still holds them; a login that binds without proof drops them.
- `THUNDERBOLT_TOKEN` is separate: headless direct managed inference only, not device-bound, revoked through the PAT lifecycle rather than CLI logout.
- Confidential models need a web session unless the operator sets `CONFIDENTIAL_API_KEYS_ENABLED=true`; otherwise a PAT request fails `WEB_LOGIN_REQUIRED`, no fallback or replay. Why that gate is an authorization choice rather than a property of the confidential transport: [backend/docs/pat-lifecycle.md](../../../backend/docs/pat-lifecycle.md).

### Auth Token and Device ID

Both live in `localStorage` under fixed keys ([src/lib/auth-token.ts](../../../src/lib/auth-token.ts)).

- **Auth token:** fixed key so `getAuthToken()` stays synchronous, as Better Auth requires. Not synced. Cleared by `clearAuthToken()` on session expiry, or via `clearLocalData()` for a full reset, which also clears the rest of `localStorage` once the token is gone.
- **Device id:** created on first read, sent as `X-Device-ID` with `X-Device-Name` on PowerSync requests so the backend can update the row and enforce revocation. A missing name becomes `Unknown device`.

---

## 6. Backend API

### PowerSync Token (`GET /powersync/token`)

- **Session path:** `validateDeviceForSync` validates, then the route issues a JWT and `touchDevice` updates the device's name, `last_seen` and `app_version` (from `X-App-Version`). It skips the write unless the name or version changed or `last_seen` is over an hour old: every device-row write adds a version to PowerSync's parameter history, which its Postgres storage never compacts.
- **Bearer token only (e.g. credential refresh):** the signed token resolves to a persisted session. A missing user row (account deleted) gives **410 Gone** `ACCOUNT_DELETED`; otherwise validation and issuance run as above.
- `X-Device-ID` is required on both paths, so a revoked device cannot buy a token by omitting the header.
- With `POWERSYNC_JWT_SECRET` unset, `createPowerSyncRoutes` returns an empty Elysia instance and mounts neither route, so requests 404. Secret set, `POWERSYNC_URL` empty: `/token` answers **503**.

### PowerSync Upload (`PUT /powersync/upload`)

- Requires an authenticated, non-anonymous user, an `X-Device-ID` header and the same `validateDeviceForSync`. Neither route creates a device: it must already be registered through `POST /v1/devices` and trusted through the envelope flow.
- A rejected operation returns **400** `UPLOAD_OPERATION_FAILED` deliberately, so the client skips `transaction.complete()` and PowerSync retries the batch. Ops for a `legacyPowerSyncTableNames` table are accepted and ignored instead (see [Removing a Synced Table](#removing-a-synced-table)).

Both routes answer **403** `ORIGIN_NOT_ALLOWED` for a cross-origin request whose `Origin` is not in the CORS set; an absent `Origin` (non-browser clients) is allowed.

Only rows with a client reason change app state ([src/db/powersync/connector.ts](../../../src/db/powersync/connector.ts) maps status and code to a `CredentialsInvalidReason`, section 7). Otherwise `fetchCredentials` returns `null` and PowerSync retries on its own schedule.

| Status | Code                       | Meaning                                              | Client reason                        |
| ------ | -------------------------- | ---------------------------------------------------- | ------------------------------------ |
| 410    | `ACCOUNT_DELETED`          | the user row is gone                                 | `account_deleted`: full reset        |
| 403    | `DEVICE_DISCONNECTED`      | `revoked_at` is set on this device                   | `device_revoked`: full reset         |
| 403    | `DEVICE_NOT_BOUND`         | the session is not bound to this `X-Device-ID`       | none: sync waits for the bind        |
| 403    | `DEVICE_NOT_TRUSTED`       | an unknown device, or an account-only or pending CLI | none (expected while approval pends) |
| 403    | `ANONYMOUS_SYNC_FORBIDDEN` | anonymous session                                    | `sync_not_permitted`: sync disabled  |
| 403    | `ORIGIN_NOT_ALLOWED`       | `Origin` outside the CORS allowlist                  | none                                 |
| 409    | `DEVICE_ID_TAKEN`          | the id is registered to another user                 | `device_id_taken`: full reset        |
| 400    | `DEVICE_ID_REQUIRED`       | no `X-Device-ID` header                              | `device_id_required`: full reset     |
| 401    | (none)                     | missing, unsigned, or expired bearer token           | `session_expired`: sign-in modal     |
| 503    | (none)                     | `/token` only: secret set but `POWERSYNC_URL` empty  | none                                 |

#### Create-only writes (`ifAbsent`)

An operation may carry `ifAbsent: true`. Only `PUT` honours it: the row is inserted when absent
and left untouched when present, instead of the usual upsert.

The client sets it on every `PUT` it uploads **before the device has completed its first sync**
(`isCreateOnlyWrite` in `src/db/powersync/connector.ts`, gated on `currentStatus.hasSynced`).
Until that first sync the device has never seen the account's state, so every row it holds is one
it invented locally: the bundled defaults and the seeded settings keys, all with deterministic
ids that collide with whatever another device already stored. Those writes are guesses, and a
guess must not beat a stored value.

Legacy provider-connection migrations also use create-only uploads on devices that have
synced before. An offline upgrade may not have downloaded this newly introduced table, so
its deterministic connection IDs can collide with remote edits or tombstones. Migration
inserts attach a local `_metadata` marker through PowerSync's `trackMetadata` support;
the connector converts marked provider-connection `PUT`s to `ifAbsent: true`. The marker
stays with the queued operation across retries and is never a synced column. Ordinary
connection creation and deliberate `PATCH` edits keep their usual semantics.

Migration-generated model links use a separate durable marker containing the original
provider. The connector sends those model `PATCH` operations with
`ifProviderConnectionUnset: { provider }`; the backend applies only the connection field,
only while the model is active, has the same provider, and still has no connection. A remote
relink, provider change, or deletion wins, including when a successful upload is retried.
Deliberate model edits carry no marker and remain unconditional.

A pre-connection client can still change a legacy URL without changing the provider or
setting a connection. The backend cannot compare that encrypted URL against the migration's
plaintext snapshot. During the coordinated rollout, use the existing `MIN_APP_VERSION` gate
to stop pre-connection clients from editing legacy routing after upgrade; this requires the
release's actual minimum version and a backend restart, not a new gating mechanism.

This is GH #1299: sync is off by default, so a second device seeds
`user_has_completed_onboarding = false` at boot, and the moment the user enables sync that seed
uploaded straight over the already-onboarded value on every other device.

`hasSynced` is a safe gate even though it is read once per CRUD transaction while uploads and
downloads run concurrently. It derives from `ps_sync_state.last_synced_at`, written only by
`sync_local`, which the core guards with `SELECT 1 FROM ps_crud LIMIT 1` over the whole table, so
a checkpoint cannot be _applied_ while any write is still queued, and the flag cannot flip
mid-drain. A download _completing_ only lands ops in `ps_oplog`. By the time the flag can flip,
there is nothing left to send.

**Deploy the backend before the client.** Elysia drops body fields it does not declare, so a
client sending `ifAbsent` or `ifProviderConnectionUnset` to a backend that predates it is silently ignored and the overwrite
behaviour returns, with no error anywhere.

Two properties keep the rule safe:

- **The op is still sent.** It is not dropped client-side. When the account genuinely lacks the
  row (the common case, since sync is off by default and most accounts have never uploaded
  anything), the row is created. Dropping it instead would leave the device holding rows the
  server has never heard of, and the first `PATCH` against one of those would miss, return 400,
  and wedge the upload queue permanently.
- **Ordinary `PATCH` edits are unconditional**; only `PUT` and explicitly marked migration
  links are constrained. PowerSync
  emits `PUT` from `INSERT` statements and `PATCH` from `UPDATE` statements (`UpdateType` in
  `@powersync/common`), so a `PUT` is a row the device made up while a `PATCH` is someone editing
  a row in front of them. That is what keeps resetting a setting to its default
  (`resetSettingToDefault`) working: it rewrites the row to content byte-identical to a fresh
  seed, so any content-based rule would swallow it.

**Known gap: pre-first-sync `PATCH`es are not fully informed either.** The rule guards writes
that carry no intent; it does not, and deliberately cannot, guard writes that do. Before its first
sync a device is editing its own seeded copy of a bundled default rather than the account's
version, so any `PATCH` it issues against a deterministic id lands on whatever the account
actually stored there. Two instances:

- **Auto-seeded settings: fixed.** `language` (`useAppLanguage`) and the four unit settings
  (`useUnitDefaults`) ship as `null` and are filled in from the browser or the region at boot.
  Reconcile used to pre-create those rows, which made the fill-in an `UPDATE` → `PATCH` and put
  it outside the guard, so a new device could overwrite an established device's chosen language
  or units. Reconcile now **skips inserting null-valued defaults** (absent is the target state
  for them), so the first write is an `INSERT` → `PUT` and the guard covers it. Two things depend
  on that row and were adjusted with it: `everyBundleRowAtTarget` treats an absent null-default
  row as at target (so the version marker still advances), and `isSettingModified` treats an
  unstamped row for a null-default key as modified (the pre-created row was what carried the
  `defaultHash` stamp behind the reset affordance). Only new installs benefit: devices that
  already created those rows keep them, and their next seed is still a `PATCH`.
- **Edits and soft-deletes of bundled defaults.** Soft-delete is `update(...).set({ deletedAt })`,
  so removing a default skill or model on a fresh device before enabling sync propagates that
  `deletedAt` onto the account's row, possibly a customized version the user has on another
  device. Accepted: constraining `PATCH` would lose real offline edits, which is worse than
  propagating one made against a stale view.

#### Which device runs onboarding

Sync is off by default, so a device signing in to an account that already exists cannot read the
synced `user_has_completed_onboarding` setting: all it has is the `false` reconcile seeded at
boot. `markOnboardedForReturningUser` (`src/lib/returning-user-onboarding.ts`) treats "the account
already existed" as "onboarding already happened" and writes the setting locally.

**It must be called from every sign-in entry point.** Reaching only the sign-in modal and the
waitlist page is GH #1299: the magic-link path left the seeded `false` in place, so the user redid
onboarding there and then uploaded that `false` over the real value on every other device.

The `isNew` flag it reads has to come from the sign-in **response**, never from `useSession()`.
The backend retires the flag inside the sign-in request (`markUserNotNew` in the auth `after`
hook), and Better Auth's session atom is fed solely by `/get-session`, so every session read
reports `false` and cannot distinguish a fresh signup from a returning sign-in.

**Not covered:** SSO. It leaves via a full page navigation and returns through a browser reload,
so there is no in-app sign-in response to read, and `markUserNotNew` never runs on that path
anyway (it is gated to `/sign-in/email-otp`), leaving the flag stuck at its `true` default for SSO
accounts. An SSO user therefore still sees onboarding on each new device until they enable sync.

### Revoke Device (`POST /v1/account/devices/:id/revoke`)

- Requires an authenticated session and an `X-Device-ID` header naming the **calling** device (**400** without it).
- With encryption metadata on the account, revocation also requires proof the caller holds the Content Key, so a stolen session cannot evict the legitimate devices. Both checks answer **403** and an account with no metadata skips them:
  - `canarySecret` (body, `maxLength: 500`) must be present and verify against the stored hash. The check keys on the metadata row's presence rather than on `canarySecretHash`, so a null hash fails closed instead of skipping the gate.
  - The calling device must be trusted, non-revoked, and `device_type = 'normal'`.
- Transactional under the per-account advisory lock: `deleteEnvelope`, `revokeDevice`, `revokeDeviceSessions` (the last only if `revokeDevice` matched a row).
- **204** on success, idempotent: an already-revoked device matches nothing and its sessions are left alone.

Deleting the envelope makes revocation durable: the wrapped Content Key is gone, so the CK stays unrecoverable even if the device's private key leaks. Nulling `node_id` de-authorizes the device on the iroh path, since `GET /v1/devices/allowlist` returns only trusted, non-revoked, non-CLI `node_id`s and a running bridge refreshes it on a 45-second membership heartbeat, tearing down sessions whose peer dropped off ([cli/src/iroh/bridge.ts](../../../cli/src/iroh/bridge.ts), [cli/src/iroh/account-allowlist.ts](../../../cli/src/iroh/account-allowlist.ts)).

### Remove Device (`DELETE /v1/devices/:deviceId`)

A hard delete, deliberately narrow: only a **revoked bridge** device (**409** otherwise, **404** if not the caller's). Revokes the device's sessions, then deletes the row. It exists because bridge registration refuses to resurrect a revoked bridge row with the same NodeId, so the tombstone must be cleared before pairing again ([backend/src/api/encryption.ts](../../../backend/src/api/encryption.ts)).

### CLI Device Registration and Logout

- `PUT /v1/account/devices/cli` needs a valid non-anonymous persisted web session plus canonical CLI device, device-name and app-version headers. Registers or touches the installation and binds that session to the device. A session binding for the first time to a row that holds keys must send `X-Device-Bind-Nonce` or gets 409 `DEVICE_KEY_PROOF_REQUIRED` (see [CLI Devices](#cli-devices)); a repeat call from the bound session needs no proof.
- `POST /v1/encryption/devices` with a `cli-` id enrols the CLI and only from the session bound to that row. Deny and cancel-pending return a CLI to account-only (envelope deleted).
- `POST /v1/account/devices/cli/logout` is remote-first: revokes the bound CLI device and all its sessions, then **204**.
- After a confirmed remote logout (or a session the server no longer accepts) the CLI removes its key file and `auth.json`. `/logout` then asks whether to leave the rest or delete it. **Delete** closes the local database, removes the whole `THUNDERBOLT_HOME` directory and exits; `thunderbolt logout` removes it right after. A failed remote logout removes nothing. A second Thunderbolt process still running can write files there again.
- Revoked devices return `DEVICE_DISCONNECTED`; invalid or expired sessions return **401**. Clients do not replay a failed inference request after login.

### Managed Catalog Privacy

`GET /v1/config` publishes managed models through `defaults.models`: versioned `SharedModel` rows without `apiKey`, plus `defaultModelId` and the rows' image-support declarations. Price tables, quota internals, credentials and other deployment secrets stay backend-only. Mandatory old-client-safe rollout order: [CLI Device Rollout](../../self-hosting/configuration.md#command-line-client-rollout).

### Encryption API Endpoints

Encryption setup, device approval, iroh pairing, key recovery. Mounted on `/v1` without a sub-prefix (unlike the account routes above), so full paths are `/v1/devices/…` and `/v1/encryption/canary`. All need an authenticated session; several also need canary proof of CK possession. Defined in `backend/src/api/encryption.ts`; key hierarchy in [e2e-encryption.md](e2e-encryption.md).

| Route                              | Purpose                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POST /devices`                    | Register a device with its public key (encryption setup)                                                     |
| `POST /devices/:deviceId/envelope` | Store a wrapped content key; also marks the target device trusted                                            |
| `GET /devices/me/envelope`         | Fetch this device's own wrapped content key                                                                  |
| `GET /encryption/canary`           | Fetch the canary used to verify a recovery key                                                               |
| `POST /devices/:deviceId/deny`     | Deny a pending device; requires `canarySecret`                                                               |
| `POST /devices/me/cancel-pending`  | Withdraw this device's own pending request; `X-Device-ID`, no canary                                         |
| `POST /devices/:deviceId/node-id`  | Attest another device's iroh `node_id`; requires `canarySecret`                                              |
| `POST /devices/me/node-id`         | Self-enroll this device's own `node_id`; no canary, it can only bind its own row                             |
| `GET /devices/allowlist`           | Trusted, non-revoked `node_id`s on the account; updated CLI bridges use bridge rows only for self-revocation |
| `POST /devices/bridge`             | Register an ACP/MCP bridge; the only way to create a `device_type = 'bridge'` row                            |
| `DELETE /devices/:deviceId`        | Hard-delete a revoked bridge row (see [Remove Device](#remove-device-delete-v1devicesdeviceid))              |

---

## 7. Frontend: Credentials-Invalid and Reset

`getCredentialsInvalidReason` ([src/db/powersync/connector.ts](../../../src/db/powersync/connector.ts)) turns the status and code above into one of six reasons, each given a different consequence by `usePowerSyncCredentialsInvalidListener` ([src/hooks/use-powersync-credentials-invalid-listener.ts](../../../src/hooks/use-powersync-credentials-invalid-listener.ts)). Four destroy local data: account deletion, a taken or missing device id, and device revocation. A session expiry must not cost the user their offline database. A seventh path watches the current device's synced `devices` row, so a revocation lands without waiting for the next token refresh.

Per-reason consequences, the watcher's cold-start guard, what `clearLocalData` ([src/lib/cleanup.ts](../../../src/lib/cleanup.ts)) tears down, and a side-by-side of both flows: [delete-account-and-revoke-device.md](delete-account-and-revoke-device.md#frontend).
