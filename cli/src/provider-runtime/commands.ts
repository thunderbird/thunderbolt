/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { sanitizeTerminalText } from '../agent/terminal-text.ts'
import type { CommandOutcome, ProviderManagerMode, ProviderManagerRunner } from './types.ts'

type RoutedSlashCommand = {
  readonly name: string
  readonly description: string
  readonly mode: ProviderManagerMode | 'permissions' | 'compact' | 'resume' | 'sync'
  readonly argumentHint?: string
  /** Set on the commands `acp serve` advertises: the hint the client shows for their input. */
  readonly serveInputHint?: string
}

/** Reserved commands shared by routing and interactive autocomplete. */
export const slashCommands = [
  { name: 'providers', description: 'Manage provider profiles', mode: 'providers' },
  { name: 'models', description: 'Choose the active model', mode: 'models' },
  { name: 'login', description: 'Sign in to Thunderbolt', mode: 'login' },
  { name: 'logout', description: 'Sign out of Thunderbolt', mode: 'logout' },
  { name: 'permissions', description: 'Choose the permission mode', mode: 'permissions' },
  {
    name: 'compact',
    description: 'Summarize earlier conversation to free up context',
    mode: 'compact',
    argumentHint: '[instructions]',
    serveInputHint: 'Optional instructions for the summary',
  },
  { name: 'resume', description: 'Continue an earlier chat', mode: 'resume', argumentHint: '[--all]' },
  { name: 'sync', description: 'Sync chats with your account', mode: 'sync', argumentHint: 'on|off|status' },
] satisfies RoutedSlashCommand[]

/** Commands the interactive front end runs itself, without the provider manager. */
export type LocalCommandHandlers = {
  readonly permissions: () => Promise<CommandOutcome>
  readonly compact: (instructions: string | undefined) => Promise<CommandOutcome>
  readonly resume: (args: string | undefined) => Promise<CommandOutcome>
  readonly sync: (args: string | undefined) => Promise<CommandOutcome>
}

type SlashCommand = (typeof slashCommands)[number]

/**
 * Match a reserved slash command. The text must be exactly `/name`, except that
 * a command with an `argumentHint` also accepts free text after whitespace.
 *
 * @returns the command and its trimmed arguments (`undefined` when blank), or
 *   `null` for text the model should receive
 */
export const parseSlashCommand = (
  text: string,
): { readonly command: SlashCommand; readonly args: string | undefined } | null => {
  const match = /^\/(\S+)(\s[\s\S]*)?$/.exec(text)
  const command = slashCommands.find(({ name }) => name === match?.[1])
  if (!match || !command) return null
  if (match[2] !== undefined && !('argumentHint' in command)) return null
  return { command, args: match[2]?.trim() || undefined }
}

/** One entry of the `/` autocomplete menu. */
export type SlashMenuItem = {
  readonly name: string
  readonly description: string
  readonly argumentHint?: string
}

/**
 * The `/` menu: the built-in commands, then one entry per skill. A skill that shares a name with a built-in is
 * not listed; the built-in's description says it was skipped. Skill text is synced from other devices, so it is
 * sanitized and collapsed to one line.
 */
export const slashMenuItems = (
  skills: readonly { readonly name: string; readonly description: string }[],
  shadowed: readonly string[],
): SlashMenuItem[] => {
  const builtIns = slashCommands.map((command): SlashMenuItem => {
    const argumentHint = 'argumentHint' in command ? command.argumentHint : undefined
    const description = shadowed.includes(command.name)
      ? `${command.description} · skill /${command.name} skipped (built-in wins)`
      : command.description
    return argumentHint ? { name: command.name, description, argumentHint } : { name: command.name, description }
  })
  const own = skills
    .filter(({ name }) => !shadowed.includes(name))
    .map(({ name, description }) => ({
      name,
      description: sanitizeTerminalText(description).replace(/\s+/g, ' ').trim(),
    }))
  return [...builtIns, ...own]
}

/** Identifies state reconciliation that must complete even when cancellation raced with its response. */
export const mustApplyAfterCancellation = (outcome: CommandOutcome): boolean =>
  outcome.kind === 'deactivate' || (outcome.kind === 'exit' && outcome.deleteLocalData === true)

/** Creates the shared pure text router for provider commands and agent input. */
export const createCommandRouter = (manager: ProviderManagerRunner, local: LocalCommandHandlers) => ({
  handle: async (text: string): Promise<CommandOutcome> => {
    const parsed = parseSlashCommand(text)
    if (parsed) {
      const { mode } = parsed.command
      if (mode === 'permissions') return local.permissions()
      if (mode === 'compact') return local.compact(parsed.args)
      if (mode === 'resume') return local.resume(parsed.args)
      if (mode === 'sync') return local.sync(parsed.args)
      return manager(mode)
    }
    if (text === 'exit' || text === 'quit') return { kind: 'exit' }
    return { kind: 'forward', text }
  },
})
