/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tool-search eval: runs local models through the production built-in adapter
 * at several context windows and records whether they find, load, and call the
 * tool each scenario needs. A window too small for every tool turns tool search
 * on; a larger one keeps every tool loaded, which is the baseline.
 *
 *   EVAL_LOCAL_MODELS=qwen3:4b,qwen3:8b bun run eval:tool-search
 *
 * See the tool-search section of README.md for every setting.
 */

import './memory-environment'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { v7 as uuidv7 } from 'uuid'
import { createBuiltInAdapter } from '@/acp/built-in-adapter'
import { getModel } from '@/dal/models'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { builtInAgent } from '@/defaults/agents'
import { createProxyFetch } from '@/lib/proxy-fetch'
import { getAuthToken } from '@/lib/auth-token'
import { getLocalSetting } from '@/stores/local-settings-store'
import type { ThunderboltUIMessage } from '@/types'
import { configureEvalModels, configureMemoryEval } from './memory-runtime'
import { createEvalAdapterContext, fetchAndParseTurn, getEvalHttpClient } from './runner'
import { localEvalModel } from './scenarios'
import { positiveFinite } from './stats'
import { measureToolOverhead } from './tool-overhead'
import {
  scoreToolSearch,
  selectToolSearchScenarios,
  toolCallsFromParts,
  type ToolSearchCall,
  type ToolSearchScenario,
  type ToolSearchScore,
} from './tool-search-scenarios'
import { restoreConsole, silenceConsole } from './ui'

type ToolSearchTrial = {
  readonly model: string
  readonly contextWindow: number
  readonly searchesForTools: boolean
  readonly scenario: string
  readonly sample: number
  readonly durationMs: number
  readonly calls: readonly ToolSearchCall[]
  readonly text: string
  readonly error?: string
  readonly finishReason: string
  readonly steps: number
  /** How many stream events of each type the final turn produced, to tell an empty reply from a dropped one. */
  readonly eventTypes: Record<string, number>
  readonly score: ToolSearchScore
}

type RunCell = { readonly model: string; readonly contextWindow: number }

/** A comma-separated setting as a trimmed list, or undefined when unset. */
const list = (value: string | undefined): string[] | undefined =>
  value
    ?.split(',')
    .map((part) => part.trim())
    .filter(Boolean)

/** Point the eval's local model row at `cell`, in a fresh database. */
const prepareCell = async ({ model, contextWindow }: RunCell): Promise<void> => {
  process.env.EVAL_LOCAL_MODEL = model
  process.env.EVAL_LOCAL_CONTEXT_WINDOW = String(contextWindow)
  await setupTestDatabase()
  await configureEvalModels()
}

/** Run one scenario's turns on a fresh thread and score the final turn. */
const runTrial = async (
  cell: RunCell,
  searchesForTools: boolean,
  scenario: ToolSearchScenario,
  sample: number,
  timeoutMs: number,
): Promise<ToolSearchTrial> => {
  await prepareCell(cell)
  const adapter = createBuiltInAdapter(builtInAgent)
  const start = performance.now()
  try {
    const selectedModel = await getModel(getDb(), localEvalModel.id)
    if (!selectedModel) {
      throw new Error('The local eval model row is missing')
    }
    const threadId = uuidv7()
    const proxyFetch = createProxyFetch({ cloudUrl: getLocalSetting('cloudUrl'), getProxyAuthToken: getAuthToken })
    const messages: ThunderboltUIMessage[] = []
    const runTurn = async (index: number) => {
      messages.push({
        id: uuidv7(),
        role: 'user',
        parts: [{ type: 'text', text: scenario.turns[index] }],
      } as ThunderboltUIMessage)
      const context = createEvalAdapterContext({
        threadId,
        selectedModel,
        messages,
        httpClient: getEvalHttpClient(),
        getProxyFetch: () => proxyFetch,
      })
      const parsed = await fetchAndParseTurn(adapter, { body: JSON.stringify({ messages }) }, context, timeoutMs)
      messages.push({ id: uuidv7(), role: 'assistant', parts: parsed.assistantParts } as ThunderboltUIMessage)
      return parsed
    }
    const parsedTurns = []
    for (const index of scenario.turns.keys()) {
      const parsed = await runTurn(index)
      parsedTurns.push(parsed)
      if (parsed.error) {
        break
      }
    }
    const final = parsedTurns.at(-1)!
    const trace = { calls: toolCallsFromParts(final.assistantParts), text: final.text, error: final.error }
    return {
      model: cell.model,
      contextWindow: cell.contextWindow,
      searchesForTools,
      scenario: scenario.id,
      sample,
      durationMs: Math.round(performance.now() - start),
      ...trace,
      finishReason: final.finishReason,
      steps: final.stepCount,
      eventTypes: (final.events ?? []).reduce<Record<string, number>>((counts, event) => {
        const type = String(event.type)
        counts[type] = (counts[type] ?? 0) + 1
        return counts
      }, {}),
      score: scoreToolSearch(scenario, trace),
    }
  } finally {
    adapter.disconnect()
    await teardownTestDatabase()
  }
}

/** The share of `trials` matching `predicate`, as "n/total". */
const share = (trials: readonly ToolSearchTrial[], predicate: (trial: ToolSearchTrial) => boolean): string =>
  `${trials.filter(predicate).length}/${trials.length}`

const escapeCell = (text: string): string => text.replaceAll('|', '\\|').replaceAll('\n', ' ')

/** Render the summary and per-trial tables. */
const renderReport = (trials: readonly ToolSearchTrial[], cells: readonly RunCell[], samples: number): string => {
  const summary = cells.map((cell) => {
    const cellTrials = trials.filter((t) => t.model === cell.model && t.contextWindow === cell.contextWindow)
    const toolTrials = cellTrials.filter((t) => !t.scenario.startsWith('control-'))
    const controls = cellTrials.filter((t) => t.scenario.startsWith('control-'))
    const meanSeconds = cellTrials.length
      ? (cellTrials.reduce((total, t) => total + t.durationMs, 0) / cellTrials.length / 1000).toFixed(1)
      : '-'
    const mode = cellTrials[0]?.searchesForTools ? 'search' : 'all tools'
    return `| ${cell.model} | ${cell.contextWindow} | ${mode} | ${share(toolTrials, (t) => t.score.passed)} | ${share(toolTrials, (t) => t.score.searched)} | ${share(toolTrials, (t) => t.score.failedCalls > 0)} | ${share(toolTrials, (t) => t.score.extraSearches > 0)} | ${share(controls, (t) => t.score.passed)} | ${meanSeconds}s |`
  })
  return [
    '# Tool search eval',
    '',
    `Production built-in adapter, local models, ${samples} sample(s) per scenario. "search" means the window was too small for every tool, so the model had to find them with \`search_tools\`; "all tools" is the baseline.`,
    '',
    '| Model | Window | Mode | Tool tasks passed | Searched | Had failed calls | Searched again | Controls passed (no tools) | Mean time |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...summary,
    '',
    '| Model | Window | Scenario | Sample | Result | Calls | Details |',
    '| --- | ---: | --- | ---: | --- | --- | --- |',
    ...trials.map(
      (t) =>
        `| ${t.model} | ${t.contextWindow} | ${t.scenario} | ${t.sample + 1} | ${t.score.passed ? 'pass' : 'fail'} | ${escapeCell(t.calls.map((c) => `${c.toolName}${c.ok ? '' : ' (error)'}`).join(' → ') || '-')} | ${escapeCell(t.score.failures.join('; '))} |`,
    ),
    '',
    'Full replies and tool errors are in the adjacent JSONL file.',
    '',
  ].join('\n')
}

const main = async (): Promise<number> => {
  const models = list(process.env.EVAL_LOCAL_MODELS) ?? list(process.env.EVAL_LOCAL_MODEL)
  if (!models?.length) {
    throw new Error('Set EVAL_LOCAL_MODELS to the Ollama models to run, such as qwen3:4b,qwen3:8b')
  }
  const windows = (list(process.env.EVAL_CONTEXT_WINDOWS) ?? ['16384', '32768']).map((value) => {
    const window = Number(value)
    if (!Number.isInteger(window) || window <= 0) {
      throw new Error(`EVAL_CONTEXT_WINDOWS entries must be positive integers, got "${value}"`)
    }
    return window
  })
  const samples = positiveFinite(process.env.EVAL_SAMPLES, 3, 'EVAL_SAMPLES')
  const timeoutMs = positiveFinite(process.env.EVAL_TIMEOUT, 300_000, 'EVAL_TIMEOUT')
  const scenarios = selectToolSearchScenarios(list(process.env.EVAL_SCENARIOS))
  const outputPath = process.env.EVAL_OUTPUT ?? 'evals/tool-search-results.md'
  const journalPath = outputPath.replace(/\.md$/, '.jsonl')
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(journalPath, '')
  await configureMemoryEval()

  const cells = models.flatMap((model) => windows.map((contextWindow) => ({ model, contextWindow })))
  const trials: ToolSearchTrial[] = []
  for (const cell of cells) {
    await prepareCell(cell)
    const { searchesForTools, totalTokens } = await measureToolOverhead(localEvalModel.id, cell.model)
    await teardownTestDatabase()
    console.log(
      `\n${cell.model} at ${cell.contextWindow} tokens: ${searchesForTools ? 'searches for tools' : 'all tools loaded'} (overhead ~${totalTokens})`,
    )
    for (const scenario of scenarios) {
      for (let sample = 0; sample < samples; sample++) {
        silenceConsole()
        const trial = await runTrial(cell, searchesForTools, scenario, sample, timeoutMs).finally(restoreConsole)
        trials.push(trial)
        appendFileSync(journalPath, `${JSON.stringify(trial)}\n`)
        writeFileSync(outputPath, renderReport(trials, cells, samples))
        const calls = trial.calls.map((c) => `${c.toolName}${c.ok ? '' : '!'}`).join(' → ') || 'no tools'
        console.log(
          `  ${trial.score.passed ? 'pass' : 'FAIL'} ${scenario.id} #${sample + 1} (${(trial.durationMs / 1000).toFixed(1)}s): ${calls}${trial.score.failures.length ? ` — ${trial.score.failures.join('; ')}` : ''}`,
        )
      }
    }
  }
  console.log(`\nReport: ${outputPath}`)
  return trials.every((trial) => trial.score.passed) ? 0 : 1
}

// The harness and database leave handles open, so exit explicitly once the report is written.
process.exit(await main())
