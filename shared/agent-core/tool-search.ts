/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tool search for models whose context window can't hold every tool definition.
 *
 * Deferred tools stay registered on the harness but out of the active set, so
 * their schemas don't ride every request. The model calls `search_tools` with a
 * few words or exact names; the best matches are returned and named in the
 * result's `details.loaded`, which the caller reads to activate them for the
 * next step. Ranking is plain keyword matching over names and descriptions: the
 * catalog is a few dozen tools at most, and a small model's query is a handful
 * of words, so anything heavier buys nothing.
 */

import type { AgentTool } from '@earendil-works/pi-agent-core'
import { Type } from '@earendil-works/pi-ai'
import { toolSearchToolName, type ToolSearchDetails } from '../tool-search-result.ts'
import { leavesRoomForHistory } from './compaction.ts'

/** The part of a tool the search reads. */
export type SearchableTool = Pick<AgentTool, 'name' | 'description'>

/** The most tools one search activates. Enough for a task that needs a pair (write, then run). */
const defaultResultLimit = 4

/** Words too common to tell tools apart. */
const stopWords = new Set([
  'a',
  'an',
  'and',
  'any',
  'can',
  'for',
  'from',
  'i',
  'in',
  'into',
  'is',
  'it',
  'me',
  'my',
  'need',
  'of',
  'on',
  'or',
  'some',
  'that',
  'the',
  'this',
  'to',
  'tool',
  'tools',
  'use',
  'want',
  'with',
])

/** Lowercase words with a trailing plural `s` dropped, so "files" finds "file". */
const tokenize = (text: string): string[] =>
  text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !stopWords.has(word))
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))

/** Whether `term` matches `word` exactly, or as a prefix of at least four letters ("spread" finds "spreadsheet"). */
const termMatches = (term: string, word: string): boolean =>
  term === word || (term.length >= 4 && word.startsWith(term)) || (word.length >= 4 && term.startsWith(word))

/** A tool's relevance to the query terms: name hits weigh three times description hits. */
const scoreTool = (terms: readonly string[], tool: SearchableTool): number => {
  const nameWords = tokenize(tool.name)
  const descriptionWords = tokenize(tool.description)
  return terms.reduce((score, term) => {
    const nameHit = nameWords.some((word) => termMatches(term, word)) ? 3 : 0
    const descriptionHit = descriptionWords.some((word) => termMatches(term, word)) ? 1 : 0
    return score + nameHit + descriptionHit
  }, 0)
}

/**
 * Rank `tools` against `query`, best first. A tool named exactly in the query
 * always comes first, so a model that already knows the name gets it.
 *
 * @param query - the model's words or exact tool names
 * @param tools - the deferred tools to search
 * @param limit - the most tools to return
 * @returns matching tools, best first; empty when nothing matches
 */
export const rankTools = <T extends SearchableTool>(
  query: string,
  tools: readonly T[],
  limit = defaultResultLimit,
): T[] => {
  const queryNames = new Set(query.toLowerCase().split(/[\s,]+/))
  const terms = [...new Set(tokenize(query))]
  return tools
    .map((tool) => ({ tool, score: (queryNames.has(tool.name.toLowerCase()) ? 100 : 0) + scoreTool(terms, tool) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ tool }) => tool)
}

/**
 * Whether a model should search for tools instead of receiving every definition:
 * true when the prompt and all tools would leave no room for a compaction summary
 * and the recent tail, the same rule compaction enforces. Models with room keep
 * every tool, so a large window never pays the extra search step.
 *
 * @param contextWindow - the model's context window; unknown (0) never searches
 * @param fullOverheadTokens - estimated prompt and tool-schema tokens with every tool active
 */
export const shouldSearchTools = (contextWindow: number, fullOverheadTokens: number): boolean =>
  contextWindow > 0 && !leavesRoomForHistory(contextWindow, fullOverheadTokens)

/** The first sentence of a description, short enough to list several in one result. */
const summarize = (description: string): string => {
  const firstSentence = description.split(/(?<=\.)\s/)[0] ?? description
  return firstSentence.length > 160 ? `${firstSentence.slice(0, 157)}...` : firstSentence
}

const toolSearchSchema = Type.Object({
  query: Type.String({
    description: 'A few words describing what you need to do, or exact tool names separated by spaces',
  }),
})

/**
 * Create the `search_tools` tool. It never activates anything itself: the
 * caller reads `details.loaded` from the result and activates those tools, as
 * each engine owns its own active set.
 *
 * Small models call a search tool only when its description says what it
 * unlocks, so `capabilities` names those things in plain words ("run shell
 * commands, render HTML pages"); a bare "find tools" description goes unused.
 *
 * @param catalog - the deferred tools to search, read on every call so it follows tool refreshes
 * @param capabilities - what the deferred tools let the model do, as a phrase that follows "you need to"
 * @returns the Pi tool
 */
export const createToolSearchTool = (
  catalog: () => readonly SearchableTool[],
  capabilities: string,
): AgentTool<typeof toolSearchSchema, ToolSearchDetails> => ({
  name: toolSearchToolName,
  label: toolSearchToolName,
  description: `Load tools that are not loaded yet. Call this first whenever you need to ${capabilities}. Pass a few words describing the task, such as "run shell command" or "create a Word document". The matching tools load and you can call them on your next step, and they stay available for the rest of the chat.`,
  parameters: toolSearchSchema,
  execute: async (_toolCallId, { query }) => {
    const tools = catalog()
    const matches = rankTools(query, tools)
    if (matches.length === 0) {
      const names = tools.map(({ name }) => name).join(', ')
      return {
        content: [
          {
            type: 'text',
            text: `No tools matched "${query}". Tools you can load: ${names}. Search again with other words or an exact name.`,
          },
        ],
        details: { loaded: [] },
      }
    }
    const listing = matches.map((tool) => `- ${tool.name}: ${summarize(tool.description)}`).join('\n')
    return {
      content: [{ type: 'text', text: `Loaded these tools. Call them directly now:\n${listing}` }],
      details: { loaded: matches.map(({ name }) => name) },
    }
  },
})
