/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { CommandOutcome, ProviderManagerMode, ProviderManagerRunner } from './types.ts'

type RoutedSlashCommand = {
  readonly name: string
  readonly description: string
  readonly mode: ProviderManagerMode | 'permissions' | 'compact'
  readonly argumentHint?: string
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
  },
] satisfies RoutedSlashCommand[]

/** Commands the interactive front end runs itself, without the provider manager. */
export type LocalCommandHandlers = {
  readonly permissions: () => Promise<CommandOutcome>
  readonly compact: (instructions: string | undefined) => Promise<CommandOutcome>
}

/**
 * Parse `/compact` and its optional free-text instructions.
 *
 * @returns `null` when the text is not a compact command, otherwise the trimmed instructions (or `undefined`)
 */
export const parseCompactCommand = (text: string): { readonly instructions: string | undefined } | null => {
  const match = /^\/compact(?:\s+([\s\S]*))?$/.exec(text.trim())
  if (!match) return null
  return { instructions: match[1]?.trim() || undefined }
}

/** Identifies state reconciliation that must complete even when cancellation raced with its response. */
export const mustApplyAfterCancellation = (outcome: CommandOutcome): boolean => outcome.kind === 'deactivate'

/** Creates the shared pure text router for provider commands and agent input. */
export const createCommandRouter = (manager: ProviderManagerRunner, local: LocalCommandHandlers) => ({
  handle: async (text: string): Promise<CommandOutcome> => {
    const compact = parseCompactCommand(text)
    if (compact) return local.compact(compact.instructions)
    const command = slashCommands.find(({ name }) => text === `/${name}`)
    if (command?.mode === 'permissions') return local.permissions()
    if (command && command.mode !== 'compact') return manager(command.mode)
    if (text === 'exit' || text === 'quit') return { kind: 'exit' }
    return { kind: 'forward', text }
  },
})
