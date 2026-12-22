/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Every built-in skill id starts with this reserved prefix; user rows get a fresh uuidv7. */
export const builtInSkillIdPrefix = '01996330-0000-7000-8000-'

/** Whether `id` carries the reserved built-in prefix. */
export const isBuiltInSkillId = (id: string): boolean => id.startsWith(builtInSkillIdPrefix)

/**
 * The slugs of the skills every app ships (`src/defaults/skills.ts`). An org skill may not take one: the
 * built-in skill already answers to it. A parity test keeps this list equal to the shipped defaults.
 */
export const reservedSkillNames: ReadonlySet<string> = new Set([
  'daily-brief',
  'important-emails',
  'search',
  'research',
  'weather',
  'link-preview',
  'connect-integration',
  'ask',
  'map',
  'office-docx',
  'office-xlsx',
  'office-pptx',
  'about-thunderbolt',
  'manage-skills',
])

/**
 * The display names of the same skills, lowercased. An org skill may not take one either: the app
 * hides an org skill named like one of the member's own, so it would be hidden for nearly everyone.
 */
export const reservedSkillLabels: ReadonlySet<string> = new Set([
  'daily brief',
  'important emails',
  'search',
  'research',
  'weather',
  'link preview',
  'connect integration',
  'ask',
  'map',
  'word documents',
  'excel workbooks',
  'powerpoint presentations',
  'about thunderbolt',
  'manage skills',
])

/** Whether `label` is a shipped skill's display name, ignoring case and surrounding space. */
export const isReservedSkillLabel = (label: string) => reservedSkillLabels.has(label.trim().toLowerCase())
