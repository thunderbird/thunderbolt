/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Sent to the composer; the fake provider answers it by calling `create_skill` with the skill below. */
export const createSkillPrompt = 'Save a skill that writes my weekly report.'

export const createdSkill = {
  name: 'e2e-weekly-report',
  label: 'E2E Weekly Report',
  description: 'Use when the user asks for their weekly report.',
  instruction: 'Summarise the week in three bullet points.',
}
