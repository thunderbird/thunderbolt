/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SkillFormValues } from './use-skill-form-state'

/**
 * Types for a skill edit the agent proposes and the user must confirm.
 *
 * Its own module so the chat store can type its queue without importing the
 * approval logic, and the logic can use the store without a cycle.
 */

/** The text fields of a skill that an edit can touch. */
export type SkillContent = {
  label: string
  description: string
  instruction: string
}

/** One edit the agent wants to make to the user's skill library. */
export type SkillChange =
  | ({ kind: 'create'; name: string } & SkillContent)
  | {
      kind: 'update'
      name: string
      /** Set when the agent proposes a new slug. */
      rename?: { to: string }
      /** Skills that mention `/name`. They stop resolving if the slug changes, whether the agent or the user changes it. */
      dependents: string[]
      before: SkillContent
      after: SkillContent
    }
  | ({ kind: 'delete'; name: string; dependents: string[] } & SkillContent)

/**
 * How a confirmation request ended. Only `approved` writes anything. The other
 * three are kept apart because the model is told which happened, and "you
 * declined" about a prompt the user never saw would be false.
 */
export type SkillChangeOutcome = 'approved' | 'denied' | 'expired' | 'unavailable'

/** What the user ended up approving: the skill's slug and text, which they may have edited in the panel. */
export type SkillChangeValues = SkillFormValues

/** The answer to a confirmation request. `values` is set only on `approved` for a create or update. */
export type SkillChangeAnswer = { outcome: SkillChangeOutcome; values?: SkillChangeValues }

/** One queued confirmation on a chat. Mirrors the Mini App approval entry. */
export type PendingSkillChange = {
  /** Identifies the entry, so the card and panel remount (and drops the previous entry's form state) when the next one is shown. */
  id: string
  change: SkillChange
  /** Resolves the blocked tool call. Safe to call more than once. `values` carries the user's edits on approval. */
  decide: (outcome: SkillChangeOutcome, values?: SkillChangeValues) => void
  /** Checks the slug the user typed before they can approve it. Returns a message to show beside the field, or null. */
  validate?: (values: SkillChangeValues) => Promise<string | null>
}
