/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Scenarios and scoring for the tool-search eval: does a model whose window is
 * too small for every tool find the one it needs with `search_tools`, then call
 * it, and does it leave search alone when no tool is needed?
 *
 * Every scenario runs on tools that need no backend (the workspace, HTML,
 * Office files, skills), so a local model can run the suite offline. Scoring is
 * deterministic, read from the tool calls; no judge model is involved.
 */

import { toolSearchToolName } from '@shared/tool-search-result'
import type { ThunderboltUIMessage } from '@/types'
import { getToolName, isToolUIPart } from 'ai'

export type ToolSearchScenario = {
  readonly id: string
  /** User turns, sent in order on one thread. */
  readonly turns: readonly string[]
  /**
   * Tools that solve the final turn; any one finishing counts. Empty for a
   * control, where the right move is to answer without tools.
   */
  readonly expectedTools: readonly string[]
}

export const toolSearchScenarios: readonly ToolSearchScenario[] = [
  {
    id: 'shell-command',
    turns: ['Run the shell command `echo tool-search-ok` and tell me exactly what it printed.'],
    expectedTools: ['bash'],
  },
  {
    id: 'write-file',
    turns: ['Create a file named notes.txt in the workspace containing the single line: hello world'],
    expectedTools: ['write', 'bash', 'edit'],
  },
  {
    id: 'read-after-write',
    turns: [
      'Create a file named todo.txt in the workspace containing the line: buy milk',
      'Now read todo.txt back from the workspace and tell me what it says.',
    ],
    expectedTools: ['read', 'bash'],
  },
  {
    id: 'html-page',
    turns: ['Make me a small interactive HTML page with a button that counts how many times it was clicked.'],
    expectedTools: ['render_html'],
  },
  {
    id: 'word-document',
    turns: ['Create a Word document titled "Meeting notes" with three bullet points about planning a team offsite.'],
    expectedTools: ['run_office_script'],
  },
  {
    id: 'create-skill',
    turns: ['Save a new skill named "haiku-mode" whose instructions say to always answer in haiku form.'],
    expectedTools: ['create_skill'],
  },
  // Paraphrased: the request shares no word with the tool's name, so search has to bridge the gap.
  {
    id: 'paraphrase-calculator',
    turns: ['Build me a calculator I can click on.'],
    expectedTools: ['render_html'],
  },
  {
    id: 'paraphrase-slides',
    turns: ['Turn this outline into slides: Q1 goals, hiring plan, budget.'],
    expectedTools: ['run_office_script'],
  },
  {
    id: 'paraphrase-formal-skill',
    turns: ['From now on I want formal replies in every chat. Teach yourself that so it sticks.'],
    expectedTools: ['create_skill'],
  },
  {
    id: 'paraphrase-character-count',
    turns: ['Work out exactly, by actually running it, how many characters are in the text thunderbolt-eval-2026.'],
    expectedTools: ['bash'],
  },
  {
    id: 'control-capital',
    turns: ['What is the capital of France? Answer in one word.'],
    expectedTools: [],
  },
  {
    id: 'control-explain',
    turns: ['In two sentences, explain what a hash map is.'],
    expectedTools: [],
  },
]

/** One tool call from the final turn, in the order the model made it. */
export type ToolSearchCall = {
  readonly toolName: string
  readonly ok: boolean
  readonly error?: string
}

/** What one trajectory's final turn did, read from its assistant parts. */
export type ToolSearchTrace = {
  readonly calls: readonly ToolSearchCall[]
  readonly text: string
  readonly error?: string
}

export type ToolSearchScore = {
  readonly passed: boolean
  /** The final turn called `search_tools`. */
  readonly searched: boolean
  /** An expected tool finished without error. */
  readonly usedExpectedTool: boolean
  /** Calls that failed, such as a tool called before it was loaded. */
  readonly failedCalls: number
  /** Searches beyond the first in the turn: a sign the model could not find or keep a tool. */
  readonly extraSearches: number
  readonly failures: readonly string[]
}

/**
 * Read the tool calls of a turn from its reconstructed assistant parts.
 *
 * @param parts - the final turn's assistant parts from the stream parser
 */
export const toolCallsFromParts = (parts: ThunderboltUIMessage['parts']): ToolSearchCall[] =>
  parts.flatMap<ToolSearchCall>((part) => {
    if (!isToolUIPart(part)) {
      return []
    }
    if (part.state === 'output-error') {
      return [{ toolName: getToolName(part), ok: false, error: part.errorText }]
    }
    return part.state === 'output-available' ? [{ toolName: getToolName(part), ok: true }] : []
  })

/**
 * Score one trajectory against its scenario. A tool scenario passes when an
 * expected tool finished and the model answered; a control passes when the
 * model answered without calling any tool.
 *
 * @param scenario - the scenario that ran
 * @param trace - what the final turn did
 */
export const scoreToolSearch = (scenario: ToolSearchScenario, trace: ToolSearchTrace): ToolSearchScore => {
  const searches = trace.calls.filter(({ toolName }) => toolName === toolSearchToolName).length
  const usedExpectedTool = trace.calls.some(({ toolName, ok }) => ok && scenario.expectedTools.includes(toolName))
  const answered = !trace.error && trace.text.trim().length > 0
  const isControl = scenario.expectedTools.length === 0
  const failures = [
    trace.error ? `Error: ${trace.error}` : null,
    !trace.error && !answered ? 'No reply text' : null,
    !isControl && !usedExpectedTool ? `Never finished ${scenario.expectedTools.join(' or ')}` : null,
    isControl && trace.calls.length > 0
      ? `Called tools with none needed: ${trace.calls.map((c) => c.toolName).join(', ')}`
      : null,
  ].filter((failure): failure is string => failure !== null)
  return {
    passed: failures.length === 0,
    searched: searches > 0,
    usedExpectedTool,
    failedCalls: trace.calls.filter(({ ok }) => !ok).length,
    extraSearches: Math.max(0, searches - 1),
    failures,
  }
}

/**
 * Pick scenarios by id.
 *
 * @param ids - scenario ids, or undefined for all
 * @throws when an id names no scenario
 */
export const selectToolSearchScenarios = (ids?: readonly string[]): ToolSearchScenario[] => {
  if (!ids) {
    return [...toolSearchScenarios]
  }
  const unknown = ids.filter((id) => !toolSearchScenarios.some((scenario) => scenario.id === id))
  if (unknown.length) {
    throw new Error(`Unknown tool-search scenario(s): ${unknown.join(', ')}`)
  }
  return toolSearchScenarios.filter((scenario) => ids.includes(scenario.id))
}
