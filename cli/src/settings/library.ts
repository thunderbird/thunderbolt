/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { encPrefix } from '../../../shared/e2ee-types.ts'
import { resolveProfileReasoningEffort } from '../../../shared/agent-core/profile-thinking-level.ts'
import {
  preferredReasoningEffort,
  resolveReasoningEffort,
  type ReasoningCapabilities,
  type ReasoningEffort,
} from '../../../shared/reasoning-effort.ts'
import { getModelReasoningEffortQuery } from '../../../shared/sync/dal/models.ts'
import { getModelProviderOptionsQuery } from '../../../shared/sync/dal/model-profiles.ts'
import { getSettings } from '../../../shared/sync/dal/settings.ts'
import type { LocalDatabase } from '../db/open.ts'

/** The synced preferences the CLI follows. */
export type SettingsSnapshot = {
  /** The app's `selected_model`: a models row id, or null when unset. */
  readonly selectedModel: string | null
}

const emptySnapshot: SettingsSnapshot = { selectedModel: null }

/**
 * The reasoning effort the account asks for on one model. A saved effort wins over the model's profile, and
 * the profile over the supported default (medium, or none on toggle models). Returns undefined when the model
 * has no reasoning control. A profile level the model cannot represent falls back to the default; the app
 * hands Pi the raw level instead.
 */
export const pickSyncedEffort = (
  saved: unknown,
  providerOptions: Record<string, unknown> | null | undefined,
  capabilities: ReasoningCapabilities,
): ReasoningEffort | undefined =>
  resolveReasoningEffort(saved, capabilities) ??
  resolveProfileReasoningEffort(providerOptions, capabilities) ??
  preferredReasoningEffort(undefined, capabilities)

/**
 * The synced model id to switch to, or null to leave the binding alone. Only the managed provider follows
 * it. An empty or still-encrypted value, the id already bound, and the value already handled are skipped.
 */
export const pickSyncedModel = (
  snapshot: SettingsSnapshot,
  providerId: string | null,
  boundModelId: string,
  handledId: string | null,
): string | null => {
  const { selectedModel } = snapshot
  if (providerId !== 'thunderbolt' || !selectedModel || selectedModel.startsWith(encPrefix)) return null
  return selectedModel === boundModelId || selectedModel === handledId ? null : selectedModel
}

/**
 * Reads the effort the account asks for on a model, given by its row id. The effort and the profile are
 * separate reads, so a profile that cannot be decrypted is treated as absent instead of failing the whole read.
 */
export const readSyncedEffort = async (
  { db }: Pick<LocalDatabase, 'db'>,
  modelId: string,
  capabilities: ReasoningCapabilities,
): Promise<ReasoningEffort | undefined> => {
  const saved = (await getModelReasoningEffortQuery(db, modelId).get())?.reasoningEffort
  const providerOptions = await (async () => {
    try {
      return (await getModelProviderOptionsQuery(db, modelId).get())?.providerOptions
    } catch {
      return undefined
    }
  })()
  return pickSyncedEffort(saved, providerOptions, capabilities)
}

/** The account's synced preferences as the session sees them, kept current while the database is open. */
export type SettingsLibrary = {
  readonly current: () => SettingsSnapshot
  /** Calls `listener` after every change to the settings, models or profiles; returns the unsubscribe. */
  readonly subscribe: (listener: (snapshot: SettingsSnapshot) => void) => () => void
  /**
   * Starts following the `settings`, `models` and `model_profiles` tables of `database`. Resolves once the
   * first read has finished, or failed with a warning.
   */
  readonly watch: (database: Pick<LocalDatabase, 'db' | 'powerSync'>, warn: (message: string) => void) => Promise<void>
  /** Stops following. Must run before the database closes; a read still in flight is dropped. */
  readonly stop: () => void
}

/** Creates a library that is empty until `watch` runs. */
export const createSettingsLibrary = (): SettingsLibrary => {
  let snapshot = emptySnapshot
  const listeners = new Set<(snapshot: SettingsSnapshot) => void>()
  const controller = new AbortController()
  const { signal } = controller

  return {
    current: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    watch: ({ db, powerSync }, warn) => {
      const read = async (): Promise<SettingsSnapshot | null> => {
        try {
          const { selected_model } = await getSettings(db, { selected_model: String }, { camelCase: false })
          return { selectedModel: selected_model }
        } catch (error) {
          if (!signal.aborted) {
            warn(`Warning: could not read your settings (${error instanceof Error ? error.message : String(error)}).\n`)
          }
          return null
        }
      }
      // Notifies on every refresh: an effort or profile row may have changed without the setting.
      const refresh = async (): Promise<void> => {
        const next = await read()
        if (!next || signal.aborted) return
        snapshot = next
        for (const listener of listeners) listener(next)
      }
      // Throttled so the burst of writes from one sync batch reads the tables once.
      powerSync.onChange(
        { onChange: refresh },
        { tables: ['settings', 'models', 'model_profiles'], signal, throttleMs: 100 },
      )
      return refresh()
    },
    stop: () => controller.abort(),
  }
}
