/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Score the keyword tool ranker on the cases in `src/acp/tool-ranking-cases.ts`:
 * how often its top picks, the tools a small-window model gets preloaded,
 * include a right tool, and how often a plain question loads any tool at all.
 * Lists every miss, to guide tool descriptions and search keywords. Makes no
 * model call.
 *
 *   bun run eval:tool-rankers
 */

import {
  freshRequests,
  heldOutQueries,
  plainQuestions,
  toolRankingCatalog,
  tunedQueries,
  userRequests,
  type QueryCase,
} from '@/acp/tool-ranking-cases'
import { keywordToolRanker } from '@shared/agent-core'

const preloadLimit = 3

const caseSets = {
  tuned: tunedQueries,
  'held-out': heldOutQueries,
  'user requests': userRequests,
  'fresh requests': freshRequests,
} as const

const percent = (hits: number, total: number): string => `${hits}/${total} (${Math.round((hits / total) * 100)}%)`

const pick = async (text: string) => keywordToolRanker(text, toolRankingCatalog, preloadLimit)

const caseSetReport = async (label: string, cases: readonly QueryCase[]): Promise<string[]> => {
  const results = await Promise.all(
    cases.map(async ([query, acceptable]) => {
      const picks = await pick(query)
      return { query, acceptable, picks, hit: picks.some((name) => acceptable.includes(name)) }
    }),
  )
  const misses = results
    .filter(({ hit }) => !hit)
    .map(
      ({ query, acceptable, picks }) =>
        `    miss: ${query} (wanted ${acceptable.join(' or ')}, got ${picks.join(', ') || 'nothing'})`,
    )
  return [`  ${label}: ${percent(results.filter(({ hit }) => hit).length, cases.length)}`, ...misses]
}

const plainReport = async (): Promise<string[]> => {
  const results = await Promise.all(plainQuestions.map(async (question) => ({ question, picks: await pick(question) })))
  const loads = results.filter(({ picks }) => picks.length > 0)
  return [
    `  plain questions that loaded a tool: ${percent(loads.length, plainQuestions.length)}`,
    ...loads.map(({ question, picks }) => `    loaded: ${question} (${picks.join(', ')})`),
  ]
}

const sections = await Promise.all(Object.entries(caseSets).map(([label, cases]) => caseSetReport(label, cases)))
console.log(['keyword ranker', ...sections.flat(), ...(await plainReport())].join('\n'))
process.exit(0)
