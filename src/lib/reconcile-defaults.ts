/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { AnyDrizzleDatabase } from '@/db/database-interface'
import type { Model, ModelProfile } from '@/types'
import { createSetting } from '@/dal'
import { eq, inArray, isNull, sql } from 'drizzle-orm'
import type { SQLiteTableWithColumns } from 'drizzle-orm/sqlite-core'
import { v7 as uuidv7 } from 'uuid'
import { modelProfilesTable, modelsTable, settingsTable, skillsTable, tasksTable } from '../db/tables'
import { defaultModelProfiles, defaultModelProfilesVersion, hashModelProfile } from '../defaults/model-profiles'
import { hashModel, type SharedModel } from '@shared/models'
import { defaultSettings, defaultSettingsVersion, hashSetting, shipsWithoutValue } from '../defaults/settings'
import { defaultSkills, defaultSkillsVersion, hashSkill, isContractSkillId } from '../defaults/skills'
import { defaultTasks, defaultTasksVersion, hashTask } from '../defaults/tasks'
import type { ModelsDefaults } from './pick-defaults'
import { restampWidgetSkillDefaultHashes } from './data-migrations/restamp-widget-skill-default-hashes'
import { upgradeModelDefaults } from './data-migrations/upgrade-model-defaults'
import { nowIso } from './utils'

/**
 * Settings keys holding the highest defaults version ever applied to this
 * account per reconciled table. See "Reconciled defaults and version bumps"
 * in AGENTS.md and the THU-637 rationale for the version-gate design; THU-677
 * extended the pattern from models-only to every reconciled table.
 *
 * Exported so read-side callers (`hasCurrentDefaultsVersions` in
 * `src/dal/settings.ts`) share the exact same key strings — a rename here
 * shouldn't require touching two files.
 */
export const versionMarkerKeys = {
  models: 'defaults_version.models',
  modelProfiles: 'defaults_version.model_profiles',
  tasks: 'defaults_version.tasks',
  skills: 'defaults_version.skills',
  settings: 'defaults_version.settings',
} as const

/**
 * Union of the marker key strings — every valid entry in a `targets` map
 * passed to `hasCurrentDefaultsVersions`. Tightens the caller/callee
 * contract so a typo like `'defaults_version.mode'` is a compile error
 * instead of a silent skip.
 */
export type VersionMarkerKey = (typeof versionMarkerKeys)[keyof typeof versionMarkerKeys]

type StoredVersion = { exists: boolean; version: number | null }
type AppliedVersions = ReadonlyMap<string, string | null>

/**
 * Read a defaults version from the transaction's batched marker snapshot. Returns
 * `exists` separately from `version` so callers can tell "row absent" from
 * "row present with garbage value" — the two need to branch to insert vs.
 * update on write-back. `version` is null when the row is absent OR its value
 * is not a finite number (treat as "safe to apply" for the gate comparison).
 */
const readAppliedVersion = (versions: AppliedVersions, key: string): StoredVersion => {
  if (!versions.has(key)) {
    return { exists: false, version: null }
  }
  const value = versions.get(key)
  if (value == null) {
    return { exists: true, version: null }
  }
  const parsed = Number(value)
  return { exists: true, version: Number.isFinite(parsed) ? parsed : null }
}

/**
 * Compute the version-gate + sync-incomplete guard for one reconciled table
 * and return the stored-marker snapshot alongside, so the caller can branch
 * on `stored.exists` for INSERT vs UPDATE on write-back without a second read.
 *
 * The gate collapses two safety concerns into one boolean:
 *   1. Version ordering — reject writes when our defaults source is not
 *      strictly newer than what has already been applied on this account
 *      (prevents older-bundle devices from downgrading newer synced rows).
 *   2. Sync-incomplete pessimism — when the local table already has rows and
 *      first-sync has not finished, we cannot trust that a missing marker
 *      means "never applied": cloud may hold both the marker and newer rows
 *      we haven't received yet. Fresh installs (0 rows) bypass this so the
 *      app still seeds bundle defaults offline.
 */
const computeCanOverwrite = (
  versions: AppliedVersions,
  versionKey: string,
  pickedVersion: number,
  hasAnyRow: boolean,
  initialSyncCompleted: boolean,
): { canOverwrite: boolean; stored: StoredVersion } => {
  const stored = readAppliedVersion(versions, versionKey)
  const rawCanOverwrite = pickedVersion > (stored.version ?? Number.NEGATIVE_INFINITY)
  // Fresh install (0 rows) always seeds; a populated table needs sync to have
  // settled before we trust the stored marker enough to write.
  const canOverwrite = rawCanOverwrite && (!hasAnyRow || initialSyncCompleted)
  return { canOverwrite, stored }
}

/**
 * Upsert a defaults version marker. Branches on `stored.exists` (not on the
 * parsed version) so a pre-existing row with a non-numeric value — data
 * corruption or an older schema — still routes to UPDATE instead of hitting a
 * primary-key conflict on INSERT. Inline SQL rather than `updateSettings`
 * because PowerSync's drizzle driver forbids nested transactions.
 */
const advanceVersionMarker = async (
  tx: AnyDrizzleDatabase,
  versionKey: string,
  version: number,
  stored: StoredVersion,
) => {
  const versionValue = String(version)
  if (!stored.exists) {
    await tx.insert(settingsTable).values({ key: versionKey, value: versionValue })
  } else {
    await tx.update(settingsTable).set({ value: versionValue }).where(eq(settingsTable.key, versionKey))
  }
}

/**
 * Options for `reconcileDefaultsForTable`.
 *
 * @property keyField - Name of the primary key field. Defaults to `'id'`.
 * @property canOverwrite - When false, this pass will not update existing rows
 *   and will not bootstrap the legacy null-defaultHash column. Set to false
 *   when the caller's defaults source is not authoritative — either strictly
 *   older than what has already been applied on this account, or when the
 *   account's true state hasn't finished syncing yet.
 * @property insertMissing - When true, insert missing rows even if
 *   `canOverwrite` is false. Set for tables where a row's presence is a hard
 *   invariant regardless of authority (e.g. model profiles are 1:1 with their
 *   parent model — a model without its profile is a runtime hazard, whereas a
 *   briefly-stale profile self-heals on sync). Defaults to `canOverwrite` so
 *   tables like models keep ghost-insert protection (see THU-637 / AGENTS.md).
 * @property canResurrect - When true, undo a cleanup-shaped soft-delete of a
 *   still-shipped default. Gated separately from `canOverwrite` because the
 *   two conditions decide different things: `canOverwrite` is "authoritative
 *   to write our bundle's content", `canResurrect` is "trustworthy view of
 *   cloud state". A device with an older bundle but fully-synced state can
 *   safely undo a pre-THU-637 client's mistaken cleanup — while a device
 *   mid-sync must not, because its local "soft-deleted" flag may just be
 *   partial delivery of an authoritative retirement. Defaults to
 *   `canOverwrite` for callers that don't split the two signals.
 * @property frozenFields - Field names that must never change on an existing
 *   row via reconcile, or a selector returning those names per default item.
 *   When updating, the existing row's value is kept for each listed field and
 *   the stored `defaultHash` reflects that post-freeze state. Protects
 *   identity-critical columns whose values establish downstream contracts —
 *   e.g. `isConfidential` on models (it selects the enclave route)
 *   and `provider` (routing). A `/config` payload cannot flip these
 *   on an existing id; a new value ships under a fresh id. Only applies to
 *   updates — inserts use the default as-is.
 * @property metadataFields - Server-owned fields intentionally excluded from
 *   the user-edit hash. Differences in these fields still trigger an update
 *   after the row's hashed fields are verified as unmodified.
 */
type FrozenField<T> = Extract<keyof T, string>

export type ReconcileDefaultsForTableOptions<T> = {
  keyField?: string
  canOverwrite?: boolean
  insertMissing?: boolean
  canResurrect?: boolean
  /**
   * Also undo a soft-delete of a row the user has edited. A user's own delete
   * scrubs `defaultHash`, so only a cleanup soft-delete (which keeps it) can
   * match, and the user's edits come back with the row.
   */
  resurrectEdited?: boolean
  frozenFields?: readonly FrozenField<T>[] | ((defaultItem: T) => readonly FrozenField<T>[])
  metadataFields?: readonly FrozenField<T>[]
  /**
   * Predicate for defaults whose absence IS the target state, so a missing row
   * must be left missing rather than seeded. The caller supplies the rule
   * because only it knows the row shape — see `shipsWithoutValue` in
   * `defaults/settings.ts` for the one use today and why it exists.
   *
   * Rows skipped this way keep `everyBundleRowAtTarget` true, on the same
   * reasoning as the `wouldOverwriteUserValue` branch: absent is where they
   * belong, so there is nothing unverified about them.
   */
  skipMissingWhen?: (defaultItem: T) => boolean
}

/**
 * Result of a `reconcileDefaultsForTable` pass.
 *
 * @property mutated - True iff at least one row was inserted or updated (this
 *   includes the legacy null-defaultHash bootstrap).
 * @property everyBundleRowAtTarget - True iff every id in `defaults` ended
 *   the pass in a state we consider "at target": either its stored
 *   `defaultHash` matches the effective target hash (content genuinely
 *   matches this version), OR it hit the `wouldOverwriteUserValue` branch
 *   (settings-only: user filled in a null-default the app expects them to
 *   own — target IS "user-owned" for those rows). False if any default row
 *   is missing without insert, user-edited (hash mismatch), soft-deleted
 *   without resurrect, or was skipped under `!canOverwrite`. Combined with
 *   `mutated` this lets callers decide when to advance an external version
 *   marker: advance when either something was written OR every row is
 *   verifiably at target (existing-users-upgrade case). Refuse when neither
 *   holds — the "all rows user-edited" case must not signal `stored=version`
 *   to peers, or fresh-install peers would receive the marker and stop
 *   seeding.
 */
export type ReconcileDefaultsForTableResult = { mutated: boolean; everyBundleRowAtTarget: boolean }

/**
 * Generic function to reconcile defaults into a table
 * Inserts new defaults and updates unmodified existing ones.
 *
 * Fetches all matching rows in a single SELECT (instead of one per item) to
 * minimize serial round-trips to the SQLite worker during boot.
 */
export const reconcileDefaultsForTable = async <T extends { defaultHash: string | null }>(
  db: AnyDrizzleDatabase,
  table: SQLiteTableWithColumns<any>,
  defaults: readonly T[],
  hashFn: (item: any) => string,
  options: ReconcileDefaultsForTableOptions<T> = {},
): Promise<ReconcileDefaultsForTableResult> => {
  const {
    keyField = 'id',
    canOverwrite = true,
    insertMissing = canOverwrite,
    canResurrect = canOverwrite,
    resurrectEdited = false,
    frozenFields = [],
    metadataFields = [],
    skipMissingWhen,
  } = options

  if (defaults.length === 0) {
    // Vacuously "at target" — no bundle-known rows means nothing to verify.
    return { mutated: false, everyBundleRowAtTarget: true }
  }

  const keyValues = defaults.map((defaultItem) => (defaultItem as any)[keyField])
  const existingRows = await db.select().from(table).where(inArray(table[keyField], keyValues))
  const existingByKey = new Map(existingRows.map((row) => [row[keyField], row] as const))

  let mutated = false
  // Starts optimistic — cleared to false as soon as any bundle-known id ends
  // the pass in a state that doesn't match the effective target: a missing
  // row we couldn't insert, a user-edited row (hash mismatch), a
  // cleanup-shaped soft-delete we couldn't resurrect, or any skip under
  // `!canOverwrite` where we can't verify or fix content.
  let everyBundleRowAtTarget = true

  for (const defaultItem of defaults) {
    const keyValue = (defaultItem as any)[keyField]
    const stored = existingByKey.get(keyValue)

    if (!stored) {
      // Defaults whose absence is the target state stay absent — see
      // `skipMissingWhen`. `everyBundleRowAtTarget` is deliberately untouched.
      if (skipMissingWhen?.(defaultItem)) {
        continue
      }

      // Row missing locally: only seed when we're allowed to. For most tables
      // that mirrors `canOverwrite` (ghost-insert protection). Tables that opt
      // into `insertMissing: true` seed regardless because their row must
      // exist for correctness (e.g. profiles paired with models).
      if (!insertMissing) {
        everyBundleRowAtTarget = false
        continue
      }
      await db.insert(table).values({
        ...defaultItem,
        defaultHash: hashFn(defaultItem),
      })
      mutated = true
      continue
    }

    // Resurrect a row soft-deleted by an older-build (pre-THU-637) client's
    // unconditional `cleanupRemovedDefaults`. Two properties make this safe:
    //   1. Cleanup only mutates `deletedAt` — content and `defaultHash` are
    //      preserved. User-driven `deleteModel` scrubs every nullable column
    //      via `clearNullableColumns`, including `defaultHash`, so a
    //      user-initiated soft-delete cannot satisfy the hash check below.
    //   2. `hashFn({...stored, deletedAt: null}) === stored.defaultHash`
    //      confirms the row's content still matches the exact default that
    //      the previous reconciler stamped — this can only be a cleanup
    //      soft-delete of a still-shipped default that just needs undoing.
    //      `resurrectEdited` skips this check: a surviving `defaultHash` alone
    //      says cleanup deleted it, so edits come back with the row.
    // Gated by `canResurrect` (not `canOverwrite`): a device with an older
    // bundle but fully-synced state can still safely un-delete a mistaken
    // cleanup, but a device mid-sync must not act on a possibly-partial
    // view of "soft-deleted". A resurrected row goes on below as alive, so its
    // `deletedAt` cannot trip the user-edit branch as a false positive.
    const isUnedited = hashFn({ ...stored, deletedAt: null }) === stored.defaultHash
    const isCleanupDeleted =
      Boolean((stored as { deletedAt?: string | null }).deletedAt) &&
      Boolean(stored.defaultHash) &&
      (resurrectEdited || isUnedited)
    if (isCleanupDeleted) {
      if (!canResurrect) {
        // Row is soft-deleted and we can't resurrect it right now — not at target.
        everyBundleRowAtTarget = false
        continue
      }
      await db.update(table).set({ deletedAt: null }).where(eq(table[keyField], keyValue))
      mutated = true
      // An edited row comes back as the user left it; an unedited one goes on to take the current default below.
      if (!isUnedited || !canOverwrite) {
        continue
      }
    }
    const existing = isCleanupDeleted ? { ...stored, deletedAt: null } : stored

    // Any write against an existing row requires authority.
    if (!canOverwrite) {
      // We couldn't compare or update. Conservatively treat as "unverified".
      everyBundleRowAtTarget = false
      continue
    }

    // Exists - check if user modified by comparing hashes
    const currentHash = hashFn(existing)

    if (!existing.defaultHash) {
      // No defaultHash - set it to the default hash to enable modification tracking
      const defaultHashValue = hashFn(defaultItem)
      await db.update(table).set({ defaultHash: defaultHashValue }).where(eq(table[keyField], keyValue))
      mutated = true
      continue
    }

    // Compute the effective default: for each `frozenFields` entry, keep the
    // existing row's value instead of the incoming default. Hash covers the
    // effective (post-freeze) state so future reconciles still recognize the
    // row as unedited. Skips the copy entirely when no fields are frozen.
    const itemFrozenFields = typeof frozenFields === 'function' ? frozenFields(defaultItem) : frozenFields
    const effectiveDefault =
      itemFrozenFields.length === 0
        ? defaultItem
        : (itemFrozenFields.reduce<T>(
            (acc, field) => ({ ...acc, [field]: (existing as any)[field] }),
            defaultItem,
          ) as T)
    const effectiveHash = itemFrozenFields.length === 0 ? hashFn(defaultItem) : hashFn(effectiveDefault)
    const metadataChanged = metadataFields.some(
      (field) => (existing as Record<string, unknown>)[field] !== (effectiveDefault as Record<string, unknown>)[field],
    )

    // If hashes don't match, user has modified (including soft-delete) - skip update.
    // A row that already holds the effective default is not an edit, though: it is
    // a value the user chose before the bundle shipped it. It takes the update
    // below, which re-stamps `defaultHash`, so a later edit reads as one; left on
    // the old hash, an edit back to the old default would look unedited and be
    // overwritten by the next bump.
    if (currentHash !== existing.defaultHash && currentHash !== effectiveHash) {
      everyBundleRowAtTarget = false
      continue
    }

    // Skip update if the effective default matches what's already stored
    // (prevents empty PATCH operations, and collapses payloads that only
    // touch frozen fields to a no-op). Server-owned metadata is intentionally
    // outside the hash, so compare it explicitly before declaring the row at
    // target.
    if (existing.defaultHash === effectiveHash && !metadataChanged) {
      continue
    }

    // Protect user-set values from being overwritten by null defaults.
    // This handles localization settings (distance_unit, etc.) where the user explicitly
    // set a value via recomputeHash, but the code default is null.
    // For non-settings tables, 'value' is undefined so this check is safely skipped.
    const wouldOverwriteUserValue = existing.value !== null && (effectiveDefault as any).value === null

    if (wouldOverwriteUserValue) {
      // User filled in a null-default setting the app expects them to own
      // (preferred_name, location_*, distance_unit, etc.). The row IS at its
      // intended target — target IS "user-owned" for these null defaults, and
      // the whole point of `wouldOverwriteUserValue` is to preserve that
      // ownership. Keeping `everyBundleRowAtTarget=true` here lets the
      // settings marker advance on the first THU-677 boot for existing users
      // who ran onboarding, instead of stranding them on the slow sync-wait
      // path until a `defaultSettingsVersion` bump fires a real mutation.
      continue
    }

    // Unmodified and default has changed - safe to update to new default
    await db
      .update(table)
      .set({
        ...effectiveDefault,
        defaultHash: effectiveHash,
      })
      .where(eq(table[keyField], keyValue))
    mutated = true
  }

  return { mutated, everyBundleRowAtTarget }
}

/**
 * Soft-delete any system default row whose id is no longer in the current
 * defaults arrays. User-created rows are left alone (guarded by
 * `!row.defaultHash` — user-created rows are inserted with a null hash).
 *
 * Sweep is unconditional for system rows — retired ids get removed even when
 * `hashFn(row) !== row.defaultHash`. Historical `hashModel` field-list
 * changes (e.g. `apiKey` removed via THU-505, `supportsParallelToolCalls`
 * added later) leave pre-existing rows with a stored `defaultHash` that no
 * longer matches a fresh recomputation, which under the previous "keep
 * edited rows" rule caused retired system models (Mistral Medium 3.1) to
 * stay stuck on user devices forever. The trade-off: a user who genuinely
 * customized a retired system model loses those tweaks — acceptable because
 * the backend routing for retired defaults is not guaranteed to remain, so
 * the row was already on borrowed time.
 *
 * Two independent gates:
 *   - `canOverwriteModels`: guards the model scan. When false (older bundle,
 *     or sync-incomplete-and-populated), we can't tell "unrecognized row" from
 *     "future default we don't yet know about", so we skip.
 *   - `initialSyncCompleted`: guards the profile scan. The profile loop
 *     trusts `aliveModelIds` derived from local state; that trust is only
 *     warranted when sync has finished. Otherwise a parent model whose
 *     alive-state hasn't synced yet could look "missing" locally and cause us
 *     to soft-delete a profile whose parent is actually still alive on cloud.
 */
export const cleanupRemovedDefaults = async (
  db: AnyDrizzleDatabase,
  canOverwriteModels: boolean,
  models: readonly SharedModel[],
  initialSyncCompleted: boolean = true,
) => {
  if (!canOverwriteModels && !initialSyncCompleted) {
    return
  }

  const now = nowIso()
  const currentModelIds = new Set(models.map((m) => m.id))

  // One SELECT serves both loops: the system-model scan below and the
  // alive-model set used by the profile loop. Models soft-deleted in the scan
  // are removed from the set in memory, matching the previous behavior of
  // querying alive ids after the deletes.
  const aliveModels = (await db.select().from(modelsTable).where(isNull(modelsTable.deletedAt))) as Model[]
  const aliveModelIds = new Set(aliveModels.map((m) => m.id))

  if (canOverwriteModels) {
    for (const row of aliveModels) {
      if (row.isSystem !== 1 || currentModelIds.has(row.id) || !row.defaultHash) {
        continue
      }
      // Sweep unconditionally — see docstring for the rationale (hash-field-
      // list drift produces false-positive "modified" state that would leave
      // retired system rows stuck on old devices).
      await db.update(modelsTable).set({ deletedAt: now }).where(eq(modelsTable.id, row.id))
      aliveModelIds.delete(row.id)
    }
  }

  // Profiles are 1:1 with models. Follow the parent model's fate — if the
  // parent isn't alive, sweep the profile too, unconditionally on hash-match
  // for the same reason the model loop does (schema-drift false positives).
  // User-created profiles (`!row.defaultHash`) are still exempt. Gated on
  // `initialSyncCompleted` so a mid-sync device (with a potentially partial
  // view of parent aliveness) stays fully non-mutating for the profiles table.
  if (!initialSyncCompleted) {
    return
  }
  const profiles = (await db
    .select()
    .from(modelProfilesTable)
    .where(isNull(modelProfilesTable.deletedAt))) as ModelProfile[]
  for (const row of profiles) {
    if (aliveModelIds.has(row.modelId) || !row.defaultHash) {
      continue
    }
    await db.update(modelProfilesTable).set({ deletedAt: now }).where(eq(modelProfilesTable.modelId, row.modelId))
  }
}

/**
 * Reconcile the `/config` models payload into `models` and their profiles.
 *
 * The models gate is the `/config` version and the profiles gate is
 * `defaultModelProfilesVersion`, each with its own account marker, which keeps
 * devices from ping-ponging a synced lineup (see `computeCanOverwrite`). Cleanup soft-deletes system rows
 * the payload no longer ships; a Customized row an admin removed and re-adds
 * comes back with the user's edits.
 */
const reconcileModels = async (
  tx: AnyDrizzleDatabase,
  source: ModelsDefaults,
  appliedVersions: AppliedVersions,
  hasAnyModelRow: boolean,
  hasAnyProfileRow: boolean,
  initialSyncCompleted: boolean,
) => {
  const gate = computeCanOverwrite(
    appliedVersions,
    versionMarkerKeys.models,
    source.version,
    hasAnyModelRow,
    initialSyncCompleted,
  )

  await cleanupRemovedDefaults(tx, gate.canOverwrite, source.data, initialSyncCompleted)

  // A cached payload older than the applied marker may still list a model a
  // newer version removed, so it must not undo that removal.
  const canResurrect = initialSyncCompleted && source.version >= (gate.stored.version ?? Number.NEGATIVE_INFINITY)

  // `frozenFields` protects two identity-critical columns from drift:
  // - `isConfidential`: preserves the connection's declared confidentiality
  //   across catalog updates. This is a provider property, not a chat lock.
  // - `provider`: routes inference to the correct upstream; flipping it
  //   under an existing id would silently misroute or break sends.
  const modelsPass = await reconcileDefaultsForTable(tx, modelsTable, source.data, hashModel, {
    canOverwrite: gate.canOverwrite,
    canResurrect,
    resurrectEdited: true,
    frozenFields: ['isConfidential', 'provider'],
    metadataFields: ['description', 'vendor'],
  })
  await upgradeModelDefaults(tx)

  // Profiles are bundled with the app, not served by `/config`, so they carry
  // their own version and marker. Bounded to the payload's ids so a retired
  // model never gets an orphan profile; a model with no bundled profile (an
  // admin's) simply has none.
  const profilesGate = computeCanOverwrite(
    appliedVersions,
    versionMarkerKeys.modelProfiles,
    defaultModelProfilesVersion,
    hasAnyProfileRow,
    initialSyncCompleted,
  )
  const canResurrectProfiles =
    initialSyncCompleted && defaultModelProfilesVersion >= (profilesGate.stored.version ?? Number.NEGATIVE_INFINITY)
  const payloadIds = new Set(source.data.map((m) => m.id))
  const profilesPass = await reconcileDefaultsForTable(
    tx,
    modelProfilesTable,
    defaultModelProfiles.filter((p) => payloadIds.has(p.modelId)),
    hashModelProfile,
    {
      keyField: 'modelId',
      canOverwrite: profilesGate.canOverwrite,
      insertMissing: true,
      canResurrect: canResurrectProfiles,
    },
  )

  // Advance each marker only under its open gate (otherwise peers would believe
  // a version was applied here that never was), and only when something was
  // written or every row is verifiably at target; an all-user-edited lineup must
  // not tell fresh-install peers to stop seeding.
  if (gate.canOverwrite && (modelsPass.mutated || modelsPass.everyBundleRowAtTarget)) {
    await advanceVersionMarker(tx, versionMarkerKeys.models, source.version, gate.stored)
  }
  if (profilesGate.canOverwrite && (profilesPass.mutated || profilesPass.everyBundleRowAtTarget)) {
    await advanceVersionMarker(tx, versionMarkerKeys.modelProfiles, defaultModelProfilesVersion, profilesGate.stored)
  }
}

export type ReconcileDefaultsOverrides = {
  /** The `/config` models payload. The device has no bundled lineup, so when
   *  this is absent reconcile leaves models and their profiles untouched. */
  models?: ModelsDefaults | null
  /** Did PowerSync's initial-sync gate finish this boot? When false (timed out
   *  or failed) we can't trust that a missing local stored version means "never
   *  applied" — cloud may hold both the version marker and newer rows we
   *  haven't received yet. Defaults to true (tests / offline first-run). */
  initialSyncCompleted?: boolean
}

export const reconcileDefaults = async (db: AnyDrizzleDatabase, overrides?: ReconcileDefaultsOverrides) => {
  const modelsSource = overrides?.models
  const initialSyncCompleted = overrides?.initialSyncCompleted ?? true

  await db.transaction(async (tx) => {
    // Snapshot every reconciled table's row existence up front. Doing this
    // per-table just before each reconcile block would poison the settings
    // hasAnyRow probe on fresh installs: earlier tables advance their version
    // markers into settingsTable via `advanceVersionMarker`, so by the time
    // the settings block ran, the "empty settings table" signal would be
    // gone. Reading all probes here — before any writes land in this
    // transaction — keeps every table's gate on the same pre-reconcile view.
    const [populated] = await tx
      .select({
        models: sql<number>`EXISTS (SELECT 1 FROM ${modelsTable})`,
        modelProfiles: sql<number>`EXISTS (SELECT 1 FROM ${modelProfilesTable})`,
        tasks: sql<number>`EXISTS (SELECT 1 FROM ${tasksTable})`,
        skills: sql<number>`EXISTS (SELECT 1 FROM ${skillsTable})`,
        settings: sql<number>`EXISTS (SELECT 1 FROM ${settingsTable})`,
      })
      .from(sql`(SELECT 1)`)
    const hasAnyModelRow = Boolean(populated.models)
    const hasAnyProfileRow = Boolean(populated.modelProfiles)
    const hasAnyTaskRow = Boolean(populated.tasks)
    const hasAnySkillRow = Boolean(populated.skills)
    const hasAnySettingsRow = Boolean(populated.settings)
    const markers = await tx
      .select({ key: settingsTable.key, value: settingsTable.value })
      .from(settingsTable)
      .where(inArray(settingsTable.key, Object.values(versionMarkerKeys)))
    const appliedVersions: AppliedVersions = new Map(markers.map(({ key, value }) => [key, value]))

    // Models reconcile only from the `/config` payload. Without one (Local
    // mode, offline first launch) rows stay as they are: no insert, no cleanup.
    if (modelsSource) {
      await reconcileModels(tx, modelsSource, appliedVersions, hasAnyModelRow, hasAnyProfileRow, initialSyncCompleted)
    }

    // Tasks / skills / settings share the same shape: gate on the
    // per-table version + sync-incomplete guard, reconcile, advance marker
    // only on a real mutation. `canResurrect` follows the models pattern —
    // it requires a trustworthy view of cloud state, otherwise a peer's
    // genuine retirement could be masquerading as a cleanup shape from our
    // partial view. No `cleanupRemovedDefaults` call targets these tables
    // today, but resurrect still runs if a peer soft-deleted a bundle-known
    // row this device still ships as default. Skills note: they superseded
    // the legacy default automations that used to seed promptsTable here.
    // See THU-547.
    //
    // Each pass is wrapped in a generic helper so its `defaults`/`hashFn` T
    // binding is captured per-call — a `for-of` over a heterogeneous config
    // array would force TS to unify T across the union and fail to typecheck.
    const runGatedPass = async <T extends { defaultHash: string | null }>(
      table: SQLiteTableWithColumns<any>,
      defaults: readonly T[],
      hashFn: (item: T) => string,
      versionKey: string,
      currentVersion: number,
      hasAnyRow: boolean,
      reconcileOptions: Pick<ReconcileDefaultsForTableOptions<T>, 'keyField' | 'frozenFields' | 'skipMissingWhen'> = {},
    ): Promise<void> => {
      const gate = computeCanOverwrite(appliedVersions, versionKey, currentVersion, hasAnyRow, initialSyncCompleted)
      // Neither content updates nor resurrection can run before sync under
      // a closed gate, so no rows need to cross the SQLite worker boundary.
      if (!gate.canOverwrite && !initialSyncCompleted) {
        return
      }

      const pass = await reconcileDefaultsForTable(tx, table, defaults, hashFn, {
        canOverwrite: gate.canOverwrite,
        canResurrect: initialSyncCompleted,
        ...reconcileOptions,
      })
      // Advance when we wrote something OR verified every row is at target.
      // See the models-path guard above for the full rationale — single-table
      // case is simpler because there's no sibling pass to coordinate with.
      if (gate.canOverwrite && (pass.mutated || pass.everyBundleRowAtTarget)) {
        await advanceVersionMarker(tx, versionKey, currentVersion, gate.stored)
      }
    }

    await runGatedPass(tasksTable, defaultTasks, hashTask, versionMarkerKeys.tasks, defaultTasksVersion, hasAnyTaskRow)
    // Main shipped weather with a full-row v4 hash before weather became a
    // locked widget contract. Re-stamp first so v5 can recognize and replace
    // that pristine row with the canonical widget instructions in this pass.
    await restampWidgetSkillDefaultHashes.run(tx)
    await runGatedPass(
      skillsTable,
      defaultSkills,
      hashSkill,
      versionMarkerKeys.skills,
      defaultSkillsVersion,
      hasAnySkillRow,
      { frozenFields: (skill) => (isContractSkillId(skill.id) ? ['enabled', 'pinnedOrder'] : []) },
    )
    await runGatedPass(
      settingsTable,
      defaultSettings,
      hashSetting,
      versionMarkerKeys.settings,
      defaultSettingsVersion,
      hasAnySettingsRow,
      // A placeholder row would turn the later seed into an UPDATE, which
      // uploads as a PATCH and escapes the create-only guard — see
      // `shipsWithoutValue`.
      { keyField: 'key', skipMissingWhen: shipsWithoutValue },
    )

    // Initialize anonymous ID for analytics (unique per user)
    await createSetting(tx, 'anonymous_id', uuidv7())
  })
}
