/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SkillDefinition } from '../../../shared/agent-core/skills.ts'
import { isBuiltInSkillId } from '../../../shared/defaults/skill-names.ts'
import { getAllSkills, validateSkillName } from '../../../shared/sync/dal/skills.ts'
import type { Skill } from '../../../shared/sync/dal/types.ts'
import type { LocalDatabase } from '../db/open.ts'
import { slashCommands } from '../provider-runtime/commands.ts'

/** The skills the CLI offers, and the names among them that a built-in `/command` takes over. */
export type SkillSnapshot = {
  readonly skills: readonly SkillDefinition[]
  /** Skill names equal to a built-in command: still loadable by the model, but not offered as `/name`. */
  readonly shadowed: readonly string[]
}

const emptySnapshot: SkillSnapshot = { skills: [], shadowed: [] }

const encryptedPrefix = '__enc:'

/**
 * Picks the rows the CLI offers: the user's own, enabled skills with a valid slug and an instruction.
 * Rows with any column still `__enc:` ciphertext (a key could not be unwrapped) are dropped. The built-in
 * app skills are left out because they depend on widgets and flows the terminal lacks.
 */
export const selectCliSkills = (rows: readonly Skill[]): SkillSnapshot => {
  const skills = rows.flatMap((row): SkillDefinition[] => {
    if (row.enabled !== 1 || isBuiltInSkillId(row.id)) return []
    if (!row.name || validateSkillName(row.name) !== null) return []
    if (!row.instruction?.trim()) return []
    if ([row.name, row.description, row.instruction].some((text) => text?.startsWith(encryptedPrefix))) return []
    return [{ name: row.name, description: row.description ?? '', instruction: row.instruction }]
  })
  const builtIns = new Set<string>(slashCommands.map(({ name }) => name))
  return { skills, shadowed: skills.map(({ name }) => name).filter((name) => builtIns.has(name)) }
}

/** The account's skills as the session sees them, kept current while the database is open. */
export type SkillLibrary = {
  readonly current: () => SkillSnapshot
  /** Calls `listener` after every change; returns the unsubscribe. */
  readonly subscribe: (listener: (snapshot: SkillSnapshot) => void) => () => void
  /**
   * Starts following the `skills` table of `database`. Resolves once the first read has finished, or failed
   * with a warning, so a caller can wait for it before accepting a prompt.
   */
  readonly watch: (database: Pick<LocalDatabase, 'db' | 'powerSync'>, warn: (message: string) => void) => Promise<void>
  /** Stops following. Must run before the database closes; a read still in flight is dropped. */
  readonly stop: () => void
}

/** Creates a library that is empty until `watch` runs. */
export const createSkillLibrary = (): SkillLibrary => {
  let snapshot = emptySnapshot
  const listeners = new Set<(snapshot: SkillSnapshot) => void>()
  const controller = new AbortController()
  const { signal } = controller

  return {
    current: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    watch: ({ db, powerSync }, warn) => {
      const read = async (): Promise<SkillSnapshot | null> => {
        try {
          return selectCliSkills(await getAllSkills(db))
        } catch (error) {
          if (!signal.aborted) {
            warn(`Warning: could not read your skills (${error instanceof Error ? error.message : String(error)}).\n`)
          }
          return null
        }
      }
      const refresh = async (): Promise<void> => {
        const next = await read()
        if (!next || signal.aborted) return
        snapshot = next
        for (const listener of listeners) listener(next)
      }
      // Throttled so the burst of writes from one sync batch reads the table once.
      powerSync.onChange({ onChange: refresh }, { tables: ['skills'], signal, throttleMs: 100 })
      return refresh()
    },
    stop: () => controller.abort(),
  }
}
