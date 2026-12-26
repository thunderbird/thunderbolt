# Reconciled Defaults

The models, model profiles, tasks, skills and settings the app ships with are **rows in the user's
database**, not render-time constants: they live in the same synced, user-editable SQLite tables as
everything else, so a shipped default is editable and the edit follows the user across devices.

`reconcileDefaults` ([`src/lib/reconcile-defaults.ts:453`](../../../src/lib/reconcile-defaults.ts))
writes a _changed_ default into those tables without clobbering user edits, and without two devices
on different builds overwriting each other forever. It runs once per boot, as step 4 of app
initialization.

Three signals decide every write:

| Signal                                        | Question                                                                             |
| --------------------------------------------- | ------------------------------------------------------------------------------------ |
| `default_hash` on the row                     | Does this row still look like the default we last wrote, or has the user edited it?  |
| The `defaults_version.*` marker in `settings` | Is our copy of the defaults newer than the newest copy ever applied to this account? |
| `initialSyncCompleted`                        | Is our view of the account's state trustworthy yet?                                  |

See also: [App Initialization](app-initialization.md) (surrounding pipeline, returning-boot fast
path) · [Composite Primary Keys and Default Data](composite-primary-keys-and-default-data.md)
(backend composite keys) · [AGENTS.md](../../../AGENTS.md#reconciled-defaults-and-version-bumps) (short
rule for changing a default).

## The five reconciled tables

| Table            | Version constant                                                       | Hash                                                           | Key       | Notable options                                                                                                |
| ---------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| `models`         | `defaultModelsVersion` (`shared/defaults/models.ts`)                   | `hashModel` (`shared/models.ts`)                               | `id`      | `frozenFields: ['isConfidential', 'provider']`, `metadataFields: ['description', 'vendor']`, `resurrectEdited` |
| `model_profiles` | `defaultModelProfilesVersion` (`src/defaults/model-profiles/index.ts`) | `hashModelProfile` (`src/defaults/model-profiles/index.ts:20`) | `modelId` | `insertMissing: true`                                                                                          |
| `tasks`          | `defaultTasksVersion` (`src/defaults/tasks.ts:70`)                     | `hashTask` (`src/defaults/tasks.ts:13`)                        | `id`      |                                                                                                                |
| `skills`         | `defaultSkillsVersion` (`src/defaults/skills.ts`)                      | `hashSkill` (`src/defaults/skills.ts:24`)                      | `id`      | `frozenFields: ['enabled', 'pinnedOrder']` for contract skills (widget + Office) only                          |
| `settings`       | `defaultSettingsVersion` (`src/defaults/settings.ts:268`)              | `hashSetting` (`src/defaults/settings.ts:14`)                  | `key`     |                                                                                                                |

- `prompts` left the list in THU-547, when skills superseded the default automations.
- `anonymous_id` is created when absent but never reconciled: its value is generated at runtime, so
  the row is deliberately out of `defaultSettings`, and `createSetting` never overwrites.

## `default_hash`: the user-edit detector

Each hash fingerprints **only user-editable fields**. Reconcile recomputes it from the stored row and
compares against the `default_hash` column: equal means untouched and updatable in place, different
means user-edited and left alone permanently. The exception is a row that already holds what the bundle
now ships, a value the user chose before it became the default: reconcile takes it and re-stamps
`default_hash`, so a later edit back to the old default still reads as an edit.

- **`hashValues` is a wire contract** ([`shared/lib/hash.ts:16`](../../../shared/lib/hash.ts)). Stored
  hashes depend on its output byte for byte across frontend, backend and shared code; changing it
  invalidates every `default_hash` in the wild.
- **Changing a hash's field list does the same for that table**: existing rows read as user-edited
  forever. `hashModel` has been through it twice (`apiKey` removed, `supportsParallelToolCalls`
  added), hence the retirement sweep ignoring the hash.
- **`deletedAt` is hashed for models, profiles and non-contract skills**, so deleting one of those
  defaults sticks. `hashTask` covers only `item` and `isComplete`; `deleteTask` scrubs the row's
  nullable columns including `default_hash`, which fails the resurrect check just as firmly.
- **Contract skills hash content only.** `hashSkill` excludes `enabled`, `pinnedOrder` and `deletedAt`
  for `isContractSkillId` ids (the widget, Office and About Thunderbolt skills): the instruction text is a locked contract
  that must update even on a skill the user turned off. `frozenFields` preserves their state instead.
- **An Office row's `instruction` is only a stub.** It says that without `run_office_script` this
  version of the app cannot run it, so the reader should create the file with its own tools or tell
  the user to update. That is true on any build older than the tool, and for its external agents:
  those builds get the rows through sync and would otherwise load a manual for a tool they lack. A
  build with the tool serves the manual from its own code (`skillInstruction`,
  `src/defaults/skills.ts:338`), so the text matches its sandbox and never reaches another build. The
  hash covers the stub, so a manual change in `src/office/skills/` needs no `defaultSkillsVersion`
  bump; the label, description or stub still do. An older build can edit or delete an Office row as
  an ordinary skill; reconcile leaves the edit as the user's, and cannot restore the delete, whose
  tombstone no longer matches the hash.
- **A null `default_hash` means user-created**, exempting the row from retirement. Reconcile
  bootstraps a missing hash on a row it recognizes.
- **`metadataFields` sit outside the hash.** `description` and `vendor` are server-owned copy;
  reconcile compares them explicitly and updates on drift. `shared/defaults/models.test.ts` hashes
  them separately, so a metadata-only change still trips the snapshot.

## The version gate: who is allowed to write

Each table with a version constant records the highest defaults version ever applied to this account
under a `defaults_version.*` key in `settings`: four keys (models, tasks, skills, settings) in
`versionMarkerKeys` ([`src/lib/reconcile-defaults.ts:44`](../../../src/lib/reconcile-defaults.ts)).
Profiles have none. The markers are settings rows, so they sync; they are the ordering signal that
stops two devices on different builds taking turns rewriting the same rows (THU-637, extended to
every reconciled table in THU-677).

`computeCanOverwrite` (`src/lib/reconcile-defaults.ts:96`) collapses two concerns into one boolean:

```ts
const rawCanOverwrite = pickedVersion > (stored.version ?? Number.NEGATIVE_INFINITY)
const canOverwrite = rawCanOverwrite && (!hasAnyRow || initialSyncCompleted)
```

- **Version ordering:** only a strictly newer defaults source may overwrite.
- **Pessimism about unsynced state:** with rows present and the initial sync incomplete, a missing
  marker is indistinguishable from one still in flight, so writing could downgrade rows a newer peer
  already shipped. Zero rows bypasses it, which is how a fresh install seeds defaults offline.

All four `hasAnyRow` probes run **once, up front, before any write in the transaction**: earlier
tables write their markers into `settings`, so a per-table probe would poison the settings one.

### Three switches, not one

`reconcileDefaultsForTable` (`src/lib/reconcile-defaults.ts:199`) splits authority into three
options; the latter two default to `canOverwrite`.

| Option          | Question                                | Behaviour                        |
| --------------- | --------------------------------------- | -------------------------------- |
| `canOverwrite`  | Is our content authoritative?           | Gates updates to existing rows   |
| `insertMissing` | Must this row exist regardless?         | Bypasses ghost-insert protection |
| `canResurrect`  | Is our view of cloud state trustworthy? | Gates undoing a soft-delete      |

- **`insertMissing`:** `model_profiles` only: a profile for a model that exists self-heals on the next
  sync. Everything else keeps ghost-insert protection, so a closed gate means no new rows.
- **`canResurrect`** tracks `initialSyncCompleted`, not `canOverwrite`, so an older-bundle-but-synced
  device can still undo a mistaken soft-delete while a mid-sync device stays non-mutating.
- Resurrection needs the row soft-deleted _and_ `hashFn({ ...existing, deletedAt: null })` still equal
  to its stored hash, so only a cleanup-shaped delete qualifies. Cleanup writes `deletedAt` alone;
  `deleteModel` ([`src/dal/models.ts:194`](../../../src/dal/models.ts)) nulls every nullable column via
  `clearNullableColumns` ([`src/lib/utils.ts:284`](../../../src/lib/utils.ts)) and `softDeleteSkill`
  ([`src/dal/skills.ts:220`](../../../src/dal/skills.ts)) wipes content fields.

### `frozenFields`: columns reconcile may never change

Listed fields keep the existing row's value on update, and the stored hash reflects that post-freeze
state so later passes still read the row as unedited.

| Field                    | Table           | Why frozen                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isConfidential`         | models          | Marks a model that runs inside the confidential-inference enclave and gives it the Private badge ([`src/settings/models/models-list.tsx`](../../../src/settings/models/models-list.tsx)). The CLI also reads it to route the model through Tinfoil, and the backend uses it with `provider` to identify managed confidential models, so flipping it under an existing id relabels and reroutes a model the user chose for its privacy |
| `provider`               | models          | Routes inference; flipping it under an existing id misroutes silently                                                                                                                                                                                                                                                                                                                                                                 |
| `enabled`, `pinnedOrder` | contract skills | Counterpart to their content-only hash: the contract text updates, the user's on/off and pin state does not                                                                                                                                                                                                                                                                                                                           |

**To change a frozen field on a model, ship a fresh model id.** Freezing applies to updates only;
inserts use the default as-is.

### When the marker advances

`canOverwrite` must hold **and** the pass must report `mutated` (something was written) or
`everyBundleRowAtTarget` (every shipped id matches the effective target hash, or took the
settings-only `wouldOverwriteUserValue` branch).

| Pass outcome                    | Marker   | Why                                                                                                                                                                                                  |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mutated                         | advances | The ordinary version bump                                                                                                                                                                            |
| At target, nothing written      | advances | Existing-user upgrade; otherwise `hasCurrentDefaultsVersions` ([`src/dal/settings.ts:256`](../../../src/dal/settings.ts)) never passes and those devices sit on the slow sync-wait path indefinitely |
| Neither (every row user-edited) | refuses  | Stamping would tell fresh-install peers the version was applied and stop them seeding their own rows                                                                                                 |

Models and profiles each decide their own marker (`reconcileModels` in `src/lib/reconcile-defaults.ts`), so
a user-edited profile does not strand the models marker, and the two advance independently.

`wouldOverwriteUserValue` is the settings half. User-owned keys (`preferred_name`, `location_*`, the
unit settings, `language`) ship a **null** value rather than being omitted from `defaultSettings`, and
that null is load-bearing: a non-null stored value against a null default is already at target, so
reconcile skips the row and still counts it at-target. Seeding code writes those rows with
`recomputeHash` so this branch recognizes them (see
[AGENTS.md](../../../AGENTS.md#units-and-their-defaults)).

## Retirement: `cleanupRemovedDefaults`

`cleanupRemovedDefaults` (`src/lib/reconcile-defaults.ts:392`) runs before the models pass. It
soft-deletes any system model row (`isSystem === 1`, non-null `default_hash`) whose id left the
defaults set, then sweeps profiles whose parent model is gone. User-created rows are exempt via the
null-hash check.

Two independent gates: the model scan needs `canOverwrite` (otherwise an unrecognized row is
indistinguishable from a future default), the profile scan needs `initialSyncCompleted` (it trusts a
locally-derived set of alive model ids that a partial sync would make wrong).

The sweep **ignores hash match**: retired ids go even from user-edited rows. Field-list drift had
already broken those hashes, so a "keep edited rows" rule left retired system models stuck on devices
forever. Customizations to a retired model are lost, which is acceptable: its backend routing is not
guaranteed to survive anyway. For models the sweep runs only with a `/config` payload, and a model an
admin removes or turns off is absent from the payload, so it is retired the same way.

A model that comes back later (an admin re-adds it) is resurrected even when the user had edited it:
the models pass sets `resurrectEdited`, which skips the hash check above. A model the user deleted
themselves stays deleted, because `deleteModel` scrubs `default_hash`.

## The `/config` channel (models only)

Every model reaches the app through `GET /config`, as `defaults.models`,
`{ version, defaultModelId?, data, imageSupport }` (`defaultModelId` is omitted when the lineup is empty) ([`backend/src/api/config.ts`](../../../backend/src/api/config.ts)).
The client caches the whole config in a `persist`-backed zustand store
([`src/api/config-store.ts`](../../../src/api/config-store.ts)), so later boots read the last-known
payload synchronously. The device has no bundled lineup and never imports `shared/defaults/models.ts`
(an ESLint rule enforces it): `pickModelsDefaults` ([`src/lib/pick-defaults.ts`](../../../src/lib/pick-defaults.ts))
returns the cached payload when it is well formed and `null` otherwise, and `null` makes reconcile skip
models and their profiles. That is the state in Local mode and on an offline first launch, and a
failed read on the backend omits `defaults.models` so a device keeps the lineup it has. A fresh online
install waits briefly for `/config` before its first reconcile. While the app is visible,
[`useConfigSync`](../../../src/hooks/use-config-sync.ts) fetches it again when the app becomes visible, on reconnect,
every five minutes and when the session changes, and reconciles the models it carries; a payload that
is not newer than the applied version leaves the device alone.

The payload is the org models table's rows the caller may use: each model that is on, on a connection
that is on, with `members`-only ones kept for a signed-in member. The backend seeds one row per slug in
`shared/defaults/models.ts` once at boot and never rewrites it from code, so seeded and admin-added
models are the same thing in the table. Seeded rows ship their slug as `model` and admin rows their
upstream id. `imageSupport` maps each row id to whether it reads images, and is the only source of
that fact on the device.

`version` is what orders devices:

- While no admin has changed a model or a connection it is `defaultModelsVersion`, so a slug added to
  the bundle reaches untouched deployments only when that constant is bumped.
- After a change it is the millisecond epoch of the latest one, which only grows. A member's read is
  one higher than a signed-out read of the same rows, so a stale or signed-out response never
  overwrites what a member's device already took.

Rollback is monotonic: a server that _lowers_ its declared version cannot overwrite. Retract a bad
set by shipping a **higher** version with reverted content.

Reconcile on the device, for models:

- **No profile filter.** A model without a bundled profile is inserted like any other; admin models
  have none, like models a user adds.
- **Cleanup is unconditional.** A system row missing from the payload is soft-deleted, as a retired
  default is.
- **The marker** advances by the ordinary rule above, with no extra condition.
- **`defaultModelId`** is read from the cached payload, not from a constant. It is the admin's pick when the caller can use it, else the first served model, and is omitted when the caller can use none.
- **Reset** on a Customized model looks the row up in the cached payload, and is hidden when there is
  none.

Reconcile receives the picked payload through `ReconcileDefaultsOverrides`; the returning-boot probe
gets the same value, so the two cannot disagree. Account switches clear the cached payload
(`src/lib/cleanup.ts`), so a payload fetched for one account never reconciles into the next.

## Changing a default

1. Edit the defaults file.
2. **Bump its version constant.** The gate requires strictly newer; without the bump nothing changes
   on any existing account. The Office skill manuals are the exception: they are code, not row
   content, so they ship with the build. Models differ, below.
3. Update the colocated snapshot test (`shared/defaults/models.test.ts`,
   `src/defaults/skills.test.ts`, `src/defaults/tasks.test.ts`, `src/defaults/settings.test.ts`). It
   fails on any content change without a matching bump and prints what to update.

A bump cannot change a frozen field on an existing row (ship a new id) and never overrides a user
edit, only rows that still hash to the previous default.

**Models.** `defaultModelsVersion` is only the version an untouched deployment ships on `/config`.
Adding a slug to the bundle needs the bump, because the backend seeds it at its next boot and devices
at the current marker would otherwise never insert it; a deployment where an admin already changed
something ships a newer version and picks the slug up without one. Editing or removing an existing
slug reaches no running deployment, bump or not, since the seed inserts each slug once. Changing a
running deployment's lineup is an Admin → Models action, or a one-off backend data migration. Never
change a bundled `model`: it is the seed key.

The array order does reach running deployments: the backend sorts the seeded rows by index at read time, so
index 0 is the default model when no admin pick applies. The coded `defaultModelId` (what the CLI shows before a catalog loads, and test
utilities) must name the same model.

**Model profiles** bump `defaultModelProfilesVersion` when a bundled profile changes (the snapshot test pins
it); a models bump does not cover them, because `/config` ships an epoch after any admin change. They are device data keyed by
seeded ids, written as literals, and `src/defaults/model-profiles.test.ts` asserts the profile set pairs
1:1 with the bundled models.

**Adding another reconciled table** with its own version constant means adding its marker to
`versionMarkerKeys` **and** to `defaultsTargets` in the init hook. `Record<VersionMarkerKey, number>`
makes the second a compile error; [App
Initialization](app-initialization.md#invariant-a-new-reconciled-table-must-join-the-probe) covers
why missing it would strand every version bump on returning devices.

## Where the code lives

| File                                                                                                              | Role                                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| [`src/lib/reconcile-defaults.ts`](../../../src/lib/reconcile-defaults.ts)                                         | Version markers, the gate, the per-table pass, the retirement sweep                    |
| [`src/lib/pick-defaults.ts`](../../../src/lib/pick-defaults.ts)                                                   | Validates the cached `/config` models payload                                          |
| [`shared/lib/hash.ts`](../../../shared/lib/hash.ts)                                                               | `hashValues`, the cross-boundary hash contract                                         |
| [`shared/defaults/models.ts`](../../../shared/defaults/models.ts)                                                 | The seed lineup and `defaultModelsVersion`; read by the backend seed, not the app      |
| [`shared/models.ts`](../../../shared/models.ts)                                                                   | `SharedModel`, `hashModel` and the image-support helpers, shared with the app          |
| [`src/defaults/`](../../../src/defaults)                                                                          | Shipped tasks, skills, settings, model profiles and their hashes                       |
| [`src/dal/settings.ts`](../../../src/dal/settings.ts)                                                             | `hasCurrentDefaultsVersions`, `updateSettings`'s `recomputeHash`                       |
| [`src/api/config-store.ts`](../../../src/api/config-store.ts)                                                     | Persisted `/config` cache carrying the models payload                                  |
| [`backend/src/api/config.ts`](../../../backend/src/api/config.ts)                                                 | The `/config` endpoint that publishes the models payload                               |
| [`src/lib/data-migrations/upgrade-model-defaults.ts`](../../../src/lib/data-migrations/upgrade-model-defaults.ts) | Model-id lineages: moves a reused id past legacy slugs even when edits block reconcile |
| [`src/lib/reconcile-defaults.test.ts`](../../../src/lib/reconcile-defaults.test.ts)                               | Both version-gate suites, `everyBundleRowAtTarget`, widget skills, cleanup             |
| [`src/lib/pick-defaults.test.ts`](../../../src/lib/pick-defaults.test.ts)                                         | The payload validation                                                                 |
