/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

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
      /** Set when the slug changes. Other skills that mention `/name` stop resolving, so they are listed. */
      rename?: { to: string; dependents: string[] }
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

/** One queued confirmation on a chat. Mirrors the Mini App approval entry. */
export type PendingSkillChange = {
  change: SkillChange
  /** Resolves the blocked tool call. Safe to call more than once. */
  decide: (outcome: SkillChangeOutcome) => void
}
