/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { settingsTable } from '@/db/tables'
import { hashValues } from '@/lib/utils'
import type { InferSelectModel } from 'drizzle-orm'

export type Setting = InferSelectModel<typeof settingsTable>

/**
 * Compute hash of user-editable fields for a setting
 */
export const hashSetting = (setting: Setting): string => {
  return hashValues([setting.key, setting.value])
}

/**
 * Default settings shipped with the application
 * These serve as the baseline for diff comparisons. Reconcile upserts the ones
 * that carry a value; the null-valued ones below are deliberately left
 * uncreated (see `shipsWithoutValue`).
 *
 * Settings the user owns (`preferred_name`, `location_*`, the unit settings,
 * `language`) ship with a **null** value rather than being left out. That null
 * is load-bearing twice over: reconcile's `wouldOverwriteUserValue` guard uses
 * it to recognize a seeded or user-set value and preserve it across a
 * `defaultSettingsVersion` bump, and reconcile skips creating a placeholder row
 * for it so the eventual seed uploads as a PUT rather than a PATCH (GH #1299).
 * A setting genuinely absent from this array is
 * unmanaged instead — `anonymous_id` and `selected_model`, which are generated
 * per device and per user.
 */

export const defaultSettingDataCollection: Setting = {
  key: 'data_collection',
  value: 'true',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingTriggersEnabled: Setting = {
  key: 'is_triggers_enabled',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingExperimentalFeatureTasks: Setting = {
  key: 'experimental_feature_tasks',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingExperimentalFeatureVoice: Setting = {
  key: 'experimental_feature_voice',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingExperimentalFeatureOtari: Setting = {
  key: 'experimental_feature_otari',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingPreferredName: Setting = {
  key: 'preferred_name',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingLocationName: Setting = {
  key: 'location_name',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingLocationLat: Setting = {
  key: 'location_lat',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingLocationLng: Setting = {
  key: 'location_lng',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * ISO 3166-1 alpha-2, written from the geocoding provider's own `country_code`
 * rather than parsed back out of `location_name`. The display name localizes;
 * the code does not.
 */
export const defaultSettingLocationCountryCode: Setting = {
  key: 'location_country_code',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * Open-Meteo (GeoNames) place id for the location above, stored so the display
 * name can be re-resolved in whatever language is active rather than frozen at
 * the language it was picked in. `location_name` stays English because it is
 * model-facing (it reaches the prompt, and the weather widget geocodes the
 * model's arguments in English); this is the handle that makes both possible
 * from one stored place. Null for rows written before THU-847 — those fall
 * back to displaying `location_name`.
 */
export const defaultSettingLocationId: Setting = {
  key: 'location_id',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * The saved location in the active language — "Munique, Baviera, Alemanha" for
 * the place `location_name` holds as "Munich, Bavaria, Germany".
 *
 * Stored rather than resolved on render because only the geocoding provider
 * knows city and region names (CLDR has neither), so an offline or standalone
 * device would otherwise be stuck showing the English name. Written for free
 * when the place is picked, since the picker already searched in the user's
 * language.
 *
 * A language change invalidates it by *clearing* it (`useLanguageSetting`),
 * which costs no network and reaches the other devices as an invalidation they
 * each act on. `useLocationNameDisplay` refills it lazily.
 *
 * Null while unresolved, and for rows written before it existed — the display
 * falls back to `location_name` until a lookup fills it in.
 */
export const defaultSettingLocationNameDisplay: Setting = {
  key: 'location_name_display',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingDistanceUnit: Setting = {
  key: 'distance_unit',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingTemperatureUnit: Setting = {
  key: 'temperature_unit',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingTimeFormat: Setting = {
  key: 'time_format',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingCurrency: Setting = {
  key: 'currency',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingIntegrationsProIsEnabled: Setting = {
  key: 'integrations_pro_is_enabled',
  value: 'true',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingContentViewWidth: Setting = {
  key: 'content_view_width',
  value: '50',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingUserHasCompletedOnboarding: Setting = {
  key: 'user_has_completed_onboarding',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

export const defaultSettingIntegrationsDoNotAskAgain: Setting = {
  key: 'integrations_do_not_ask_again',
  value: 'false',
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * UI language as a BCP-47 tag. Ships as null (rendered as 'en' via the
 * `useSettings` schema fallback); while unmodified it is seeded from
 * `navigator.languages` on boot (see `useAppLanguage`), so an explicit user
 * choice is the only thing that pins it. The null default matters: reconcile's
 * `wouldOverwriteUserValue` guard only protects seeded values across
 * `defaultSettingsVersion` bumps when the shipped default is null — the same
 * mechanic as the country-derived unit defaults.
 */
export const defaultSettingLanguage: Setting = {
  key: 'language',
  value: null,
  updatedAt: null,
  defaultHash: null,
  userId: null,
}

/**
 * Array of all default settings for iteration
 */
export const defaultSettings: ReadonlyArray<Setting> = [
  defaultSettingDataCollection,
  defaultSettingTriggersEnabled,
  defaultSettingExperimentalFeatureTasks,
  defaultSettingExperimentalFeatureVoice,
  defaultSettingPreferredName,
  defaultSettingLocationName,
  defaultSettingLocationLat,
  defaultSettingLocationLng,
  defaultSettingLocationCountryCode,
  defaultSettingLocationId,
  defaultSettingLocationNameDisplay,
  defaultSettingDistanceUnit,
  defaultSettingTemperatureUnit,
  defaultSettingTimeFormat,
  defaultSettingCurrency,
  defaultSettingIntegrationsProIsEnabled,
  defaultSettingUserHasCompletedOnboarding,
  defaultSettingContentViewWidth,
  defaultSettingIntegrationsDoNotAskAgain,
  defaultSettingLanguage,
  defaultSettingExperimentalFeatureOtari,
  // Ships no value: a missing `memory_enabled` reads as `savedMemoriesDefault` (on), and a value stored by onboarding
  // or Settings → Memory wins. Seeding 'true' instead could outvote a 'false' from a device that has not synced yet
  // (its first upload is create-only), and would make a later rollback impossible, since a seeded 'true' and a
  // chosen 'true' look the same. Reference earlier chats stays off until the user turns it on.
  { key: 'memory_enabled', value: null, updatedAt: null, defaultHash: null, userId: null },
  { key: 'session_history_enabled', value: null, updatedAt: null, defaultHash: null, userId: null },
  { key: 'memory_provider', value: null, updatedAt: null, defaultHash: null, userId: null },
] as const

/** What a missing `memory_enabled` means wherever the stored value is read. Onboarding keeps its own switch position. */
export const savedMemoriesDefault = true

/**
 * Monotonic version of the shipped setting defaults. Bump every time
 * `defaultSettings` changes in any way. Reconcile uses this as the ordering
 * signal so multi-device sync groups converge without ping-ponging (THU-637
 * pattern extended to settings in THU-677): a device only overwrites existing
 * rows when this bundled version is strictly newer than the highest ever
 * applied on this account.
 *
 * The paired snapshot test in `settings.test.ts` fails on any change to this
 * file's defaults without a matching version bump.
 */
export const defaultSettingsVersion = 10

/**
 * Whether the bundle ships no value for a setting, leaving something else to
 * supply it — `language` from the browser, the unit settings from the region,
 * `preferred_name` and `location_*` from the user.
 *
 * Two behaviours key off this, which is why it lives here instead of being
 * re-derived at each site:
 *
 * - Reconcile creates no row for it at all, so the eventual seed is an INSERT
 *   (uploaded as a PUT, covered by the create-only guard) rather than an UPDATE
 *   (a PATCH, which is not) — GH #1299.
 * - `isSettingModified` treats an unstamped row for one of these as modified,
 *   because reconcile was never there to stamp it with a default hash.
 */
export const shipsWithoutValue = (setting: Setting): boolean => setting.value === null
