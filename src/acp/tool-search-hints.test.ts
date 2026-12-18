/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { rankTools } from '@shared/agent-core'
import {
  freshRequests,
  heldOutQueries,
  plainQuestions,
  toolRankingCatalog,
  tunedQueries,
  userRequests,
  type QueryCase,
} from './tool-ranking-cases'
import { describeToolCapabilities } from './tool-search-hints'

/** Whether a search for `query` loads one of the acceptable tools. */
const loads = ([query, acceptable]: QueryCase): boolean =>
  rankTools(query, toolRankingCatalog).some(({ name }) => acceptable.includes(name))

/** The tools preloaded for a whole user message: the ranker's top three. */
const preloads = (message: string) => rankTools(message, toolRankingCatalog, 3).map(({ name }) => name)

/** The messages in `cases` whose preloaded tools include none of the acceptable ones. */
const preloadMisses = (cases: readonly QueryCase[]): string[] =>
  cases.filter(([message, acceptable]) => !preloads(message).some((name) => acceptable.includes(name))).map(([m]) => m)

describe('built-in tool search', () => {
  it('loads the right tool for the queries the keywords were tuned against', () => {
    expect(tunedQueries.filter((query) => !loads(query)).map(([query]) => query)).toEqual([])
  })

  it('loads the right tool for most held-out queries', () => {
    const misses = heldOutQueries.filter((query) => !loads(query)).map(([query]) => query)
    // 10/16 loaded when first written and 16/16 since the job keywords, which were
    // partly tuned against these. A miss still lists every tool, so the model can
    // ask again by exact name. Never raise this to pass.
    expect(misses.length).toBeLessThanOrEqual(1)
  })

  it('preloads a right tool for whole user messages, including ones never tuned against', () => {
    expect(preloadMisses(userRequests)).toEqual([])
    // Measured when written: 15/16, up from 11/16 before the job keywords. Never raise this to pass.
    expect(preloadMisses(freshRequests).length).toBeLessThanOrEqual(1)
  })

  it('preloads nothing for most plain questions', () => {
    // Measured when written: 3/12 load a tool, on surface words ("write a poem", "the plot of Hamlet").
    // A false load only costs window room; the model still decides whether to call it. Never raise this to pass.
    expect(plainQuestions.filter((question) => preloads(question).length > 0).length).toBeLessThanOrEqual(3)
  })

  it('gives every built-in tool a capability phrase', () => {
    expect(describeToolCapabilities(toolRankingCatalog.map(({ name }) => name))).not.toContain('use ')
  })
})

describe('describeToolCapabilities', () => {
  it('joins distinct phrases into one sentence fragment', () => {
    expect(describeToolCapabilities(['render_html'])).toBe('render HTML pages')
    expect(describeToolCapabilities(['bash', 'render_html'])).toBe('run shell commands and render HTML pages')
    expect(describeToolCapabilities(['read', 'write', 'bash', 'create_skill'])).toBe(
      'read, write and edit workspace files, run shell commands, and create or manage skills',
    )
    expect(describeToolCapabilities(['weather'])).toBe('use weather')
  })
})
