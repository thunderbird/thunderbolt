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
export type SearchableTool = Pick<AgentTool, 'name' | 'description'> & {
  /**
   * Words a user or model might use for this tool that its name and first
   * sentence lack, such as "webpage" or "button" for an HTML tool. Small models
   * describe the task, not the tool, so these carry most of the matching.
   */
  readonly keywords?: readonly string[]
}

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

/** The first sentence of a description, which says what the tool is for; the rest is usage detail. */
const firstSentence = (description: string): string => description.split(/(?<=\.)\s/)[0] ?? description

/** A tool's searchable words, by field. */
type ToolWords = { readonly name: string[]; readonly keywords: string[]; readonly purpose: string[] }

const toolWords = (tool: SearchableTool): ToolWords => ({
  name: tokenize(tool.name),
  keywords: tokenize((tool.keywords ?? []).join(' ')),
  purpose: tokenize(firstSentence(tool.description)),
})

const matchesAny = (term: string, words: readonly string[]): boolean => words.some((word) => termMatches(term, word))

/**
 * How much a field hit counts: the name most, curated keywords next, the
 * description's first sentence least.
 */
const fieldWeights = { name: 3, keywords: 2, purpose: 1 } as const

/**
 * Rank `tools` against `query`, best first. A tool named exactly in the query
 * always comes first, so a model that already knows the name gets it. Other
 * tools score by field hits, each weighted by how rare the term is across the
 * catalog, so "file" or "create" (in half the tools) count for little and
 * "spreadsheet" counts for a lot.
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
  const indexed = tools.map((tool) => ({ tool, words: toolWords(tool) }))
  const all = (words: ToolWords): string[] => [...words.name, ...words.keywords, ...words.purpose]
  const rarity = (term: string): number => {
    const matching = indexed.filter(({ words }) => matchesAny(term, all(words))).length
    return matching === 0 ? 0 : Math.log(1 + tools.length / matching)
  }
  const weights = new Map(terms.map((term) => [term, rarity(term)]))
  const score = (words: ToolWords): number =>
    terms.reduce((total, term) => {
      const field = (['name', 'keywords', 'purpose'] as const).find((key) => matchesAny(term, words[key]))
      return total + (field ? fieldWeights[field] * weights.get(term)! : 0)
    }, 0)
  return indexed
    .map(({ tool, words }) => ({ tool, score: (queryNames.has(tool.name.toLowerCase()) ? 100 : 0) + score(words) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ tool }) => tool)
}

/**
 * Picks the tools a request most likely needs, by name, best first. The app runs
 * one before each send for a model that searches for tools, and loads the top
 * picks up front, so a small model can act without searching first.
 */
export type ToolRanker = (
  request: string,
  tools: readonly SearchableTool[],
  limit: number,
) => Promise<readonly string[]>

/** The default {@link ToolRanker}: {@link rankTools}' keyword matching, on the device. */
export const keywordToolRanker: ToolRanker = async (request, tools, limit) =>
  rankTools(request, tools, limit).map(({ name }) => name)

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
  const sentence = firstSentence(description)
  return sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence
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
 * @param admit - picks which matched tools can load, such as those that still fit the context window; the
 *   result names only those, and tells the model the rest found no room
 * @returns the Pi tool
 */
export const createToolSearchTool = (
  catalog: () => readonly SearchableTool[],
  capabilities: string,
  admit: (names: readonly string[]) => readonly string[] = (names) => names,
): AgentTool<typeof toolSearchSchema, ToolSearchDetails> => ({
  name: toolSearchToolName,
  label: toolSearchToolName,
  description: `Load tools that are not loaded yet. Call this first whenever you need to ${capabilities}. Pass a few words describing the task, such as "run shell command" or "create a Word document". The matching tools load and you can call them on your next step, and they stay available for the rest of the chat.`,
  parameters: toolSearchSchema,
  execute: async (_toolCallId, { query }) => {
    const tools = catalog()
    const matches = rankTools(query, tools)
    if (matches.length === 0) {
      // Keywords miss paraphrases, so on a miss the model does the semantic match:
      // it sees every tool's purpose and asks again by exact name, which always ranks first.
      const catalogListing = tools.map((tool) => `- ${tool.name}: ${summarize(tool.description)}`).join('\n')
      return {
        content: [
          {
            type: 'text',
            text: `No tools matched "${query}", so nothing was loaded. These tools can be loaded:\n${catalogListing}\nCall ${toolSearchToolName} again with the exact names of the tools you need.`,
          },
        ],
        details: { loaded: [] },
      }
    }
    const admitted = new Set(admit(matches.map(({ name }) => name)))
    const loaded = matches.filter(({ name }) => admitted.has(name))
    const refused = matches.filter(({ name }) => !admitted.has(name)).map(({ name }) => name)
    const listing = loaded.map((tool) => `- ${tool.name}: ${summarize(tool.description)}`).join('\n')
    const lines = [
      ...(loaded.length ? [`Loaded these tools. Call them directly now:\n${listing}`] : []),
      ...(refused.length
        ? [`Not loaded, because this model's context window has no room left for them: ${refused.join(', ')}.`]
        : []),
    ]
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      details: { loaded: loaded.map(({ name }) => name) },
    }
  },
})
