/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Types for a skill deletion the agent asks for and the user must confirm.
 *
 * Its own module so the chat store can type its queue without importing the
 * request logic, and the logic can use the store without a cycle.
 */

/** The skill the agent wants to delete, as the warning names it. */
export type SkillDelete = {
  name: string
  /** Display name shown in the warning. */
  label: string
  /** Skills that mention `/name` and stop resolving once it is gone. */
  dependents: string[]
}

/**
 * How a confirmation request ended. Only `approved` deletes anything. The other
 * three are kept apart because the model is told which happened, and "you
 * declined" about a warning the user never saw would be false.
 */
export type SkillDeleteOutcome = 'approved' | 'denied' | 'expired' | 'unavailable'

/** One queued confirmation on a chat. Mirrors the Mini App approval entry. */
export type PendingSkillDelete = {
  /** Identifies the entry, so the warning remounts when the next one is shown. */
  id: string
  skill: SkillDelete
  /** Resolves the blocked tool call. Safe to call more than once. */
  decide: (outcome: SkillDeleteOutcome) => void
}
