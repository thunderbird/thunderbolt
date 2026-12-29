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
import { useChatStore } from '@/chats/chat-store'
import { useConfigStore } from '@/api/config-store'
import { isContractSkillId, selectAgentManagedSkillRows, selectListedSkillRows } from '@/defaults/skills'
import { selectOperatorAppName } from '@/lib/branding-selectors'
import type { Skill } from '@/types'
import { titleCaseFromSlug } from './display'
import { findDependents } from './find-dependents'
import { requestSkillDelete } from './request-skill-delete'
import type { SkillDeleteOutcome } from './skill-delete'
import { trackSkillEvent } from './telemetry'

type SkillManagementToolsOptions = {
  db: AnyDrizzleDatabase
  /** The chat to show skills and ask for confirmation in. */
  chatThreadId: string
}

const slugSchema = z
  .string()
  .describe(
    'The skill\'s slug (its `name` in list_skills and get_skill): lowercase letters, digits and hyphens, e.g. "weekly-report"',
  )

/** What the model is told when the user did not confirm a deletion, so it can answer honestly. */
const outcomeMessages: Record<Exclude<SkillDeleteOutcome, 'approved'>, string> = {
  denied: 'The user declined the deletion. The skill was kept.',
  expired: 'The user did not answer in time, so the skill was kept. Ask again if the deletion is still wanted.',
  unavailable: 'The user could not be asked, so the skill was kept.',
}

/** Built-in skills (widget and Office contracts) ship with the app and cannot be edited or deleted. */
const assertEditable = (id: string, name: string) => {
  if (isContractSkillId(id)) {
    throw new Error(`Skill "${name}" is built in and cannot be changed. It can only be turned on or off in Settings.`)
  }
}

/**
 * The tools' view of the library: the rows this deployment lists (no About Thunderbolt once rebranded), where a
 * built-in owns its name. Reads the config store imperatively, like `selectEnabledSkillDefinitions`.
 */
const getManagedSkills = async (db: AnyDrizzleDatabase) => {
  const keepsThunderboltName = selectOperatorAppName(useConfigStore.getState().config) === undefined
  return selectAgentManagedSkillRows(selectListedSkillRows(await getAllSkills(db), keepsThunderboltName))
}

/** Fetch a skill by name, throwing when it is missing. */
const getManagedSkill = async (db: AnyDrizzleDatabase, name: string) => {
  const skill = (await getManagedSkills(db)).find((row) => row.name === name)
  if (!skill) {
    throw new Error(`Skill "${name}" was not found.`)
  }
  return skill
}

/** Fetch a user skill by name, throwing when it is missing or built in. */
const getEditableSkill = async (db: AnyDrizzleDatabase, name: string) => {
  const skill = await getManagedSkill(db, name)
  assertEditable(skill.id, name)
  return skill
}

/** The text fields of a skill that an update can touch. */
type SkillContent = { label: string; description: string; instruction: string }

/** A skill's editable text. Rows predating the `label` column show the title-cased slug, as Settings does. */
const toContent = ({ name, label, description, instruction }: Skill): SkillContent => ({
  label: label ?? titleCaseFromSlug(name),
  description,
  instruction,
})

/** The tail of the agent's pending skill writes, shared by every chat's tools. */
let writeQueue: Promise<unknown> = Promise.resolve()

/**
 * Run a write after every earlier one has finished. The name check and the write are separate queries, names are not
 * unique in the table, and a model may call several tools at once, so two creates or renames run side by side could
 * both pass the check and save one slug twice. Holding the check and the write together closes that window.
 */
const serializedWrite = <T>(run: () => Promise<T>): Promise<T> => {
  const result = writeQueue.then(run)
  writeQueue = result.catch(() => undefined)
  return result
}

/** Throw when a slug cannot be used: malformed, or already taken by another skill. */
const assertSlugAvailable = async (db: AnyDrizzleDatabase, slug: string, hint = '') => {
  const invalid = validateSkillName(slug)
  if (invalid) {
    throw new Error(invalid)
  }
  if (await getSkillByName(db, slug)) {
    throw new Error(`A skill named "${slug}" already exists.${hint}`)
  }
}

/**
 * Whether a skill differs from the snapshot the user was asked about. The confirmation can wait minutes, in which time
 * another chat or device may have edited or deleted it, and the user must not lose a version they never saw.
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

/**
 * Create the tools the agent uses to list, read, show, add, update, rename and delete skills in the
 * user's library.
 *
 * Every tool validates first, so a bad call fails before anything changes. A create or update is saved at once and the
 * skill opens in the chat's skill panel, where the user reviews it and can edit or delete it themselves. A delete waits
 * for the user to confirm the warning Settings shows. Writes go through the same DAL the Settings screen uses, so slug
 * rules, name collisions and the built-in lock hold here as well, and a deletion is a soft delete that syncs.
 *
 * @param options - the database to write to and the chat to show skills in
 * @returns tools keyed by name, ready to merge into a request's toolset
 */
export const createSkillManagementTools = ({ db, chatThreadId }: SkillManagementToolsOptions): Record<string, Tool> => {
  /** Open a skill in the chat's skill panel. False when the chat has no live session to show it in. */
  const show = ({ id, name }: Skill) => useChatStore.getState().requestSkillView(chatThreadId, name, id)

  /** Report a write with the skill read back from the database, so the model sees what was actually stored. */
  const echoWrite = async (status: string, skillId: string, extra: Record<string, unknown> = {}) => {
    const skill = await getSkill(db, skillId)
    if (!skill) {
      throw new Error('The skill could not be read back after saving.')
    }
    return JSON.stringify({ status, skill: describeSkill(skill), shownToUser: show(skill), ...extra })
  }

  return {
    create_skill: tool({
      description:
        'Add a new skill to the user\'s library. It is saved at once and opened for the user beside the chat, where they can review, edit or delete it. Read the "manage-skills" skill first.',
      inputSchema: z.object({
        name: slugSchema,
        label: z.string().min(1).describe('Display name shown to the user, e.g. "Weekly Report"'),
        description: z
          .string()
          .min(1)
          .describe('When to use this skill. This is all the model sees before loading it, so be specific'),
        instruction: z.string().min(1).describe('What to do once the skill is loaded'),
      }),
      execute: (input) =>
        serializedWrite(async () => {
          await assertSlugAvailable(db, input.name, ' Use update_skill to change it.')
          const created = await createSkill(db, input)
          trackSkillEvent('skill_created', { instruction_length: input.instruction.length })
          return echoWrite('created', created.id)
        }),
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

    view_skill: tool({
      description:
        "Show one of the user's skills to them, opened beside the chat as Settings shows it, where they can read, edit or delete it themselves. Use it when the user asks to see, show or open a skill, instead of pasting its text into your reply.",
      inputSchema: z.object({ name: slugSchema }),
      execute: async ({ name }) => {
        const skill = await getManagedSkill(db, name)
        // Built-ins have no Settings page to open; the model usually wants their instructions.
        if (isContractSkillId(skill.id)) {
          throw new Error(
            `Skill "${name}" is built in, so it cannot be opened here. To use its instructions, call the skill tool with this name.`,
          )
        }
        if (!show(skill)) {
          return 'The skill could not be shown, because this chat is not open. Nothing changed.'
        }
        return JSON.stringify({ status: 'shown', name: skill.name, label: toContent(skill).label })
      },
    }),

    list_skills: tool({
      description:
        "List every skill in the user's library as currently saved, with name (the slug to pass to the other skill tools), label, description, whether it is enabled, and whether it is built in (and so cannot be changed). Use it to see what exists before creating, renaming or deleting.",
      inputSchema: z.object({}),
      execute: async () =>
        JSON.stringify(
          (await getManagedSkills(db)).map((skill) => ({
            ...describeSkill(skill),
            instruction: undefined,
            builtIn: isContractSkillId(skill.id),
          })),
        ),
    }),

    update_skill: tool({
      description:
        "Change one of the user's skills, including renaming its slug with newName. Pass only what changes. It is saved at once and opened for the user beside the chat, where they can review, edit or delete it.",
      inputSchema: z.object({
        name: slugSchema,
        newName: slugSchema
          .optional()
          .describe('Rename the skill to this slug. Other skills that mention the old one are not rewritten'),
        label: z.string().min(1).optional(),
        description: z.string().min(1).optional(),
        instruction: z.string().min(1).optional(),
      }),
      execute: ({ name, newName, ...patch }) =>
        serializedWrite(async () => {
          const skill = await getEditableSkill(db, name)
          const before = toContent(skill)
          const renamed = newName !== undefined && newName !== name
          if (renamed) {
            await assertSlugAvailable(db, newName)
          }
          const changes = Object.fromEntries(
            Object.entries(patch).filter(
              ([field, value]) => value !== undefined && value !== before[field as keyof SkillContent],
            ),
          )
          if (!renamed && Object.keys(changes).length === 0) {
            throw new Error('Nothing to change: the supplied fields match the current skill.')
          }
          await updateSkill(db, skill.id, renamed ? { ...changes, name: newName } : changes)
          trackSkillEvent('skill_edited', { renamed })
          const dependents = renamed ? findDependents(name, await getAllSkills(db)).map(({ name: other }) => other) : []
          return echoWrite(
            'updated',
            skill.id,
            renamed ? { staleMentionsOf: `/${name}`, stillMentionedBy: dependents } : {},
          )
        }),
    }),

    delete_skill: tool({
      description:
        "Delete one of the user's skills. The user is asked to confirm first; it is then removed on every device. Built-in skills cannot be deleted.",
      inputSchema: z.object({ name: slugSchema }),
      execute: async ({ name }, { abortSignal }) => {
        const skill = await getEditableSkill(db, name)
        const dependents = findDependents(name, await getAllSkills(db)).map((dependent) => dependent.name)
        const outcome = await requestSkillDelete(
          chatThreadId,
          { name, label: toContent(skill).label, dependents },
          abortSignal,
        )
        // A turn stopped just as the user confirmed must not delete either.
        abortSignal?.throwIfAborted()
        if (outcome !== 'approved') {
          return outcomeMessages[outcome]
        }
        if (await hasChangedSince(db, skill)) {
          return 'The skill changed or was deleted while waiting for confirmation, so nothing was deleted. Call get_skill and ask again if it should still go.'
        }
        await softDeleteSkill(db, skill.id)
        trackSkillEvent('skill_deleted', {})
        return JSON.stringify({ status: 'deleted', name, stillMentionedBy: dependents })
      },
    }),
  }
}
