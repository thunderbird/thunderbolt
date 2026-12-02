/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { tool, type Tool } from 'ai'
import { z } from 'zod'
import {
  createSkill,
  getAllSkills,
  getSkill,
  getSkillByName,
  softDeleteSkill,
  updateSkill,
  validateSkillName,
} from '@/dal/skills'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { isContractSkillId } from '@/defaults/skills'
import type { Skill } from '@/types'
import { titleCaseFromSlug } from './display'
import { findDependents } from './find-dependents'
import { requestSkillChange } from './request-skill-change'
import type { SkillChange, SkillChangeOutcome, SkillContent } from './skill-change'
import { trackSkillEvent } from './telemetry'

type SkillManagementToolsOptions = {
  db: AnyDrizzleDatabase
  /** The chat to ask for confirmation in. */
  chatThreadId: string
}

const slugSchema = z
  .string()
  .describe(
    'The skill\'s slug (its `name` in list_skills and get_skill): lowercase letters, digits and hyphens, e.g. "weekly-report"',
  )

/** What the model is told when the user did not approve, so it can answer honestly. */
const outcomeMessages: Record<Exclude<SkillChangeOutcome, 'approved'>, string> = {
  denied: 'The user declined this change. Nothing was saved.',
  expired: 'The user did not answer in time, so nothing was saved. Ask again if the change is still wanted.',
  unavailable: 'The user could not be asked, so nothing was saved.',
}

/** Built-in skills (widget and Office contracts) ship with the app and cannot be edited or deleted. */
const assertEditable = (id: string, name: string) => {
  if (isContractSkillId(id)) {
    throw new Error(`Skill "${name}" is built in and cannot be changed. It can only be turned on or off in Settings.`)
  }
}

/** Fetch a user skill by name, throwing when it is missing or built in. */
const getEditableSkill = async (db: AnyDrizzleDatabase, name: string) => {
  const skill = await getSkillByName(db, name)
  if (!skill) {
    throw new Error(`Skill "${name}" was not found.`)
  }
  assertEditable(skill.id, name)
  return skill
}

/** A skill's editable text. Rows predating the `label` column show the title-cased slug, as Settings does. */
const toContent = ({ name, label, description, instruction }: Skill): SkillContent => ({
  label: label ?? titleCaseFromSlug(name),
  description,
  instruction,
})

const changedWhileWaitingMessage =
  'The skill changed or was deleted while waiting for approval, so nothing was saved. Call get_skill and propose the change again.'

/**
 * Whether a skill differs from the snapshot the user approved. The approval wait can last minutes, in which time
 * another chat or device may have edited or deleted it, and writing by id would then overwrite or revive that row.
 */
const hasChangedSince = async (db: AnyDrizzleDatabase, snapshot: Skill): Promise<boolean> => {
  const current = await getSkill(db, snapshot.id)
  return (
    !current ||
    current.name !== snapshot.name ||
    JSON.stringify(toContent(current)) !== JSON.stringify(toContent(snapshot))
  )
}

/** A skill as the model sees it after reading or writing: the saved state, not the request. */
const describeSkill = (skill: Skill) => ({ name: skill.name, ...toContent(skill), enabled: skill.enabled === 1 })

/** Read a skill back from the database and report it, so a write echoes what was actually stored. */
const echoSkill = async (
  db: AnyDrizzleDatabase,
  status: string,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<string> => {
  const skill = await getSkillByName(db, name)
  if (!skill) {
    throw new Error(`Skill "${name}" could not be read back after saving.`)
  }
  return JSON.stringify({ status, skill: describeSkill(skill), ...extra })
}

/**
 * Create the tools the agent uses to list, read, add, update, rename and delete skills in the
 * user's library.
 *
 * Every tool validates first, so the user is never asked about an edit that
 * would fail, then blocks on the user's confirmation and writes only after
 * `approved`. The write goes through the same DAL the Settings screen uses, so
 * slug rules, name collisions and the built-in lock hold here as well, and a
 * deletion is a soft delete that syncs.
 *
 * @param options - the database to write to and the chat to ask in
 * @returns tools keyed by name, ready to merge into a request's toolset
 */
export const createSkillManagementTools = ({ db, chatThreadId }: SkillManagementToolsOptions): Record<string, Tool> => {
  /**
   * Ask the user; returns a message for the model when the change must not proceed, else null. A turn stopped while
   * the card was up settles it as unavailable, and one stopped just as the user approved must not write either.
   */
  const confirm = async (change: SkillChange, abortSignal?: AbortSignal): Promise<string | null> => {
    const outcome = await requestSkillChange(chatThreadId, change, abortSignal)
    abortSignal?.throwIfAborted()
    return outcome === 'approved' ? null : outcomeMessages[outcome]
  }

  return {
    create_skill: tool({
      description:
        'Propose a new skill for the user\'s library. The slug and uniqueness are checked before the user is asked, so a rejected call costs no approval. The user sees the full text and must approve before anything is saved. Read the "manage-skills" skill first.',
      inputSchema: z.object({
        name: slugSchema,
        label: z.string().min(1).describe('Display name shown to the user, e.g. "Weekly Report"'),
        description: z
          .string()
          .min(1)
          .describe('When to use this skill. This is all the model sees before loading it, so be specific'),
        instruction: z.string().min(1).describe('What to do once the skill is loaded'),
      }),
      execute: async ({ name, label, description, instruction }, { abortSignal }) => {
        const slugError = validateSkillName(name)
        if (slugError) {
          throw new Error(slugError)
        }
        if (await getSkillByName(db, name)) {
          throw new Error(`A skill named "${name}" already exists. Use update_skill to change it.`)
        }
        const declined = await confirm({ kind: 'create', name, label, description, instruction }, abortSignal)
        if (declined) {
          return declined
        }
        await createSkill(db, { name, label, description, instruction })
        trackSkillEvent('skill_created', { instruction_length: instruction.length })
        return echoSkill(db, 'created', name)
      },
    }),

    get_skill: tool({
      description:
        "Read one of the user's skills as currently saved: name (the slug to pass to the other skill tools), label, description, instruction and enabled. Use it before update_skill or delete_skill, since the skill tool returns only the instruction and the prompt's list may be stale.",
      inputSchema: z.object({ name: slugSchema }),
      execute: async ({ name }) => {
        const skill = await getEditableSkill(db, name)
        return JSON.stringify(describeSkill(skill))
      },
    }),

    list_skills: tool({
      description:
        "List every skill in the user's library as currently saved, with name (the slug to pass to the other skill tools), label, description, whether it is enabled, and whether it is built in (and so cannot be changed). Use it to see what exists before creating, renaming or deleting.",
      inputSchema: z.object({}),
      execute: async () =>
        JSON.stringify(
          (await getAllSkills(db)).map((skill) => ({
            ...describeSkill(skill),
            instruction: undefined,
            builtIn: isContractSkillId(skill.id),
          })),
        ),
    }),

    update_skill: tool({
      description:
        "Propose changes to one of the user's skills, including renaming its slug with newName. Pass only what changes. The user sees what is replaced and must approve before anything is saved.",
      inputSchema: z.object({
        name: slugSchema,
        newName: slugSchema
          .optional()
          .describe('Rename the skill to this slug. Other skills that mention the old one are not rewritten'),
        label: z.string().min(1).optional(),
        description: z.string().min(1).optional(),
        instruction: z.string().min(1).optional(),
      }),
      execute: async ({ name, newName, ...patch }, { abortSignal }) => {
        const skill = await getEditableSkill(db, name)
        const before = toContent(skill)
        const renamed = newName !== undefined && newName !== name
        if (renamed) {
          const slugError = validateSkillName(newName)
          if (slugError) {
            throw new Error(slugError)
          }
          if (await getSkillByName(db, newName)) {
            throw new Error(`A skill named "${newName}" already exists.`)
          }
        }
        const changes = Object.fromEntries(
          Object.entries(patch).filter(
            ([field, value]) => value !== undefined && value !== before[field as keyof SkillContent],
          ),
        )
        if (!renamed && Object.keys(changes).length === 0) {
          throw new Error('Nothing to change: the supplied fields match the current skill.')
        }
        const rename = renamed
          ? { to: newName, dependents: findDependents(name, await getAllSkills(db)).map(({ name: other }) => other) }
          : undefined
        const declined = await confirm(
          { kind: 'update', name, rename, before, after: { ...before, ...changes } },
          abortSignal,
        )
        if (declined) {
          return declined
        }
        if (await hasChangedSince(db, skill)) {
          return changedWhileWaitingMessage
        }
        await updateSkill(db, skill.id, renamed ? { ...changes, name: newName } : changes)
        trackSkillEvent('skill_edited', { renamed })
        return echoSkill(
          db,
          'updated',
          renamed ? newName : name,
          rename && { staleMentionsOf: `/${name}`, stillMentionedBy: rename.dependents },
        )
      },
    }),

    delete_skill: tool({
      description:
        "Propose deleting one of the user's skills. The user must approve; it is then removed on every device. Built-in skills cannot be deleted.",
      inputSchema: z.object({ name: slugSchema }),
      execute: async ({ name }, { abortSignal }) => {
        const skill = await getEditableSkill(db, name)
        const dependents = findDependents(name, await getAllSkills(db)).map((dependent) => dependent.name)
        const declined = await confirm({ kind: 'delete', name, dependents, ...toContent(skill) }, abortSignal)
        if (declined) {
          return declined
        }
        if (await hasChangedSince(db, skill)) {
          return changedWhileWaitingMessage
        }
        await softDeleteSkill(db, skill.id)
        trackSkillEvent('skill_deleted', {})
        return JSON.stringify({ status: 'deleted', name, stillMentionedBy: dependents })
      },
    }),
  }
}
