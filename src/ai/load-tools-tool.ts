/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * On-demand loading of deferred tools.
 *
 * Deferred tools stay registered but out of the active set, so their
 * definitions don't ride every request. There are two kinds:
 * - MCP connection tools. The system prompt lists their names and the model
 *   calls `load_tools` to activate the ones it needs.
 * - Skill-gated tools, which a skill teaches. Loading the skill, with the
 *   `skill` tool or the user's `/skill` token, activates them alongside its
 *   instructions.
 *
 * A tool loaded earlier in a chat stays active for the rest of it: the state is
 * derived from the chat's own calls rather than stored.
 */

import { extractLastUserText, resolveSkillTokenSkills } from '@/skills/resolve-skill-system-messages'
import { skillToolName } from '@/skills/skill-tool'
import type { ThunderboltUIMessage } from '@/types'
import { normalizeSkillName } from '@shared/agent-core/skills'
import { getToolName, isToolUIPart, tool, type Tool } from 'ai'
import { z } from 'zod'

export const loadToolsToolName = 'load_tools'

/** Tools a skill teaches, each with the names of the skills that activate it. */
export type SkillGatedTools = ReadonlyMap<string, ReadonlySet<string>>

/** The tools one send registers but keeps inactive until the chat loads them. */
export type DeferredTools = {
  /** MCP connection tools, loaded by name through `load_tools`. */
  readonly connectionToolNames: ReadonlySet<string>
  readonly skillGatedTools: SkillGatedTools
}

export type LoadToolsResult = {
  readonly loaded: string[]
  readonly notFound: string[]
}

/**
 * Split requested names into known connection tools and unknown names, without duplicates.
 *
 * @param requested - names the model asked for; non-string entries are ignored
 * @param connectionToolNames - every registered connection tool name
 */
export const resolveToolNames = (
  requested: readonly unknown[],
  connectionToolNames: ReadonlySet<string>,
): LoadToolsResult => {
  const names = [...new Set(requested.filter((name): name is string => typeof name === 'string'))]
  return {
    loaded: names.filter((name) => connectionToolNames.has(name)),
    notFound: names.filter((name) => !connectionToolNames.has(name)),
  }
}

/** Read `names` from a `load_tools` call's input, which may come from history or a weak model. */
const namesFromLoadToolsInput = (input: unknown): unknown[] => {
  const names = (input as { names?: unknown } | null | undefined)?.names
  return Array.isArray(names) ? names : []
}

/**
 * Create the `load_tools` tool, which activates connection tools by name.
 *
 * Execution only validates and echoes the names; each engine activates them
 * for the following steps. Throws when no name matches so the model sees an
 * error and can retry with names from the system prompt.
 *
 * @param connectionToolNames - every registered connection tool name
 */
export const createLoadToolsTool = (
  connectionToolNames: ReadonlySet<string>,
): Tool<{ names: string[] }, LoadToolsResult> =>
  tool({
    description:
      'Load connection tools by exact name so you can call them. Names are listed under Connected MCP Servers in the system prompt. Loaded tools stay available for the rest of the chat.',
    inputSchema: z.object({
      names: z.array(z.string()).min(1).describe('Exact tool names to load'),
    }),
    execute: async ({ names }) => {
      const result = resolveToolNames(names, connectionToolNames)
      if (result.loaded.length === 0) {
        throw new Error(`No connection tools match: ${result.notFound.join(', ')}`)
      }
      return result
    },
  })

type FinishedCall = { readonly toolName: string; readonly input: unknown }

/** The skill a `skill` call's input names, which may come from history or a weak model. */
const skillNameFromInput = (input: unknown): string | undefined => {
  const name = (input as { name?: unknown } | null | undefined)?.name
  return typeof name === 'string' ? normalizeSkillName(name) : undefined
}

/** The skill-gated tools that any of `skillNames` activates. */
const toolsTaughtBy = (skillNames: ReadonlySet<string>, skillGatedTools: SkillGatedTools): string[] =>
  [...skillGatedTools].filter(([, skills]) => [...skills].some((name) => skillNames.has(name))).map(([tool]) => tool)

/**
 * Deferred tools loaded by the given successful calls: connection tools a
 * `load_tools` call named, and skill-gated tools whose skill a `skill` call loaded.
 *
 * @param calls - finished tool calls, from history or either engine
 * @param deferred - the send's deferred tools
 */
export const loadedToolNamesFromCalls = (calls: readonly FinishedCall[], deferred: DeferredTools): string[] => [
  ...resolveToolNames(
    calls.filter((call) => call.toolName === loadToolsToolName).flatMap((call) => namesFromLoadToolsInput(call.input)),
    deferred.connectionToolNames,
  ).loaded,
  ...toolsTaughtBy(
    new Set(calls.flatMap((call) => (call.toolName === skillToolName ? (skillNameFromInput(call.input) ?? []) : []))),
    deferred.skillGatedTools,
  ),
]

/**
 * Skill-gated tools that the `/skill` tokens in the message being answered
 * activate. Those tokens load the skill's instructions for this send only, so
 * earlier messages' tokens count only through the tool's own use.
 */
const toolsLoadedByTokens = (messages: readonly ThunderboltUIMessage[], skillGatedTools: SkillGatedTools): string[] => {
  const skillNames = [...new Set([...skillGatedTools.values()].flatMap((names) => [...names]))]
  const tokenSkills = resolveSkillTokenSkills(
    extractLastUserText(messages),
    skillNames.map((name) => ({ name, instruction: name })),
  )
  return toolsTaughtBy(new Set(tokenSkills.map(({ name }) => name)), skillGatedTools)
}

/**
 * Deferred tools the chat history has loaded or used.
 *
 * A tool counts when a finished `load_tools` or `skill` call loaded it, when a
 * call to it finished, or when the message being answered has a `/skill` token
 * for its skill. The use rule keeps tools working in chats that used them
 * before they were deferred. Names are re-resolved against the current send, so
 * a tool from a connection removed since then drops out.
 *
 * @param messages - the chat's UI messages
 * @param deferred - the send's deferred tools
 */
export const loadedToolNamesFromHistory = (
  messages: readonly ThunderboltUIMessage[],
  deferred: DeferredTools,
): string[] => {
  const calls = messages.flatMap((message) =>
    message.parts.flatMap((part) =>
      isToolUIPart(part) && part.state === 'output-available'
        ? [{ toolName: getToolName(part), input: part.input }]
        : [],
    ),
  )
  const used = calls
    .map((call) => call.toolName)
    .filter((name) => deferred.connectionToolNames.has(name) || deferred.skillGatedTools.has(name))
  return [
    ...new Set([
      ...loadedToolNamesFromCalls(calls, deferred),
      ...used,
      ...toolsLoadedByTokens(messages, deferred.skillGatedTools),
    ]),
  ]
}

/**
 * Active tool names: every tool that is not deferred, plus the loaded deferred tools.
 *
 * @param allToolNames - every registered tool name
 * @param deferred - the send's deferred tools
 * @param loaded - deferred tools loaded so far in the chat
 */
export const selectActiveToolNames = (
  allToolNames: readonly string[],
  deferred: DeferredTools,
  loaded: readonly string[],
): string[] => {
  const loadedSet = new Set(loaded)
  const isDeferred = (name: string) => deferred.connectionToolNames.has(name) || deferred.skillGatedTools.has(name)
  return allToolNames.filter((name) => !isDeferred(name) || loadedSet.has(name))
}

type FinishedStep = { readonly toolResults: readonly { readonly toolName: string; readonly input: unknown }[] }

/**
 * Deferred tools loaded by the successful calls in AI SDK steps.
 *
 * @param steps - finished steps of one `streamText` run
 * @param deferred - the send's deferred tools
 */
export const loadedToolNamesFromSteps = (steps: readonly FinishedStep[], deferred: DeferredTools): string[] =>
  loadedToolNamesFromCalls(
    steps.flatMap((step) => step.toolResults),
    deferred,
  )

/**
 * Active tool names for one AI SDK step: every tool that is not deferred, plus
 * the deferred tools loaded before this run or by an earlier step of it.
 *
 * @param allToolNames - every registered tool name
 * @param deferred - the send's deferred tools
 * @param loadedBefore - deferred tools loaded before this `streamText` run
 * @param steps - the run's finished steps
 */
export const selectStepActiveToolNames = (
  allToolNames: readonly string[],
  deferred: DeferredTools,
  loadedBefore: readonly string[],
  steps: readonly FinishedStep[],
): string[] =>
  selectActiveToolNames(allToolNames, deferred, [...loadedBefore, ...loadedToolNamesFromSteps(steps, deferred)])
