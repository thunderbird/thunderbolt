/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { buildToolSearchNote, composeAppHarnessSystemPrompt } from '@/acp/built-in-adapter'
import { describeToolCapabilities, withSearchKeywords } from '@/acp/tool-search-hints'
import { prepareAiRequestConfig } from '@/ai/fetch'
import {
  BrowserExecutionEnv,
  createToolSearchTool,
  shouldSearchTools,
  toPiAgentTools,
} from '../../../shared/agent-core/index.ts'
import { createBrowserCodingTools } from '../../../shared/agent-core/coding-tools/index.ts'
import { estimatePromptOverhead, minimumContextWindowFor } from '../../../shared/agent-core/compaction.ts'
import { getEvalHttpClient } from './runner'

export type ToolOverhead = {
  readonly modelName: string
  readonly contextWindow: number | null
  readonly systemPromptTokens: number
  readonly tools: readonly { readonly name: string; readonly tokens: number }[]
  /** The prompt and every tool except connection tools, which load on demand regardless. */
  readonly totalTokens: number
  /** The smallest window that leaves room for history beside {@link totalTokens}. */
  readonly minimumWindow: number
  /** Whether a send on this model searches for tools instead of receiving them all. */
  readonly searchesForTools: boolean
  /** The compact prompt, the search note, the always-loaded tools and `search_tools`: the overhead on a
   *  first turn for a model whose window cannot hold the full prompt. */
  readonly compactSearchTokens: number
  /** The compact prompt alone, with the search note. */
  readonly compactSystemPromptTokens: number
  readonly compactPrompt: string
}

const alwaysLoadedToolNames = new Set(['skill', 'get_app_context', 'load_tools'])

/**
 * Measure the built-in agent's fixed prompt and tool overhead for a model in the
 * eval database, with the request builder and estimator a send uses. Makes no
 * model call.
 *
 * @param modelId - the model row to build the request for
 * @param modelName - the label to report
 */
export const measureToolOverhead = async (modelId: string, modelName: string): Promise<ToolOverhead> => {
  const config = await prepareAiRequestConfig({
    modelId,
    httpClient: getEvalHttpClient(),
    chatThreadId: 'tool-overhead-probe',
  })
  const systemPrompt = composeAppHarnessSystemPrompt(config)
  const env = new BrowserExecutionEnv({ cwd: '/workspace' })
  const tools = [...createBrowserCodingTools(env, { cwd: '/workspace' }), ...(await toPiAgentTools(config.toolset))]
  const eagerTools = tools.filter(({ name }) => !config.connectionToolNames.has(name))
  const totalTokens = estimatePromptOverhead(systemPrompt, eagerTools)
  const deferred = eagerTools.filter(({ name }) => !alwaysLoadedToolNames.has(name))
  const builtInNames = deferred.map(({ name }) => name)
  const compactPrompt = composeAppHarnessSystemPrompt(
    { ...config, stableSystemPrompt: config.compactStableSystemPrompt },
    [buildToolSearchNote(builtInNames)],
    null,
  )
  const searchTool = createToolSearchTool(() => withSearchKeywords(deferred), describeToolCapabilities(builtInNames))
  const activeTools = [...eagerTools.filter(({ name }) => alwaysLoadedToolNames.has(name)), searchTool]
  return {
    compactSearchTokens: estimatePromptOverhead(compactPrompt, activeTools),
    compactSystemPromptTokens: estimatePromptOverhead(compactPrompt, []),
    compactPrompt,
    modelName,
    contextWindow: config.model.contextWindow,
    systemPromptTokens: estimatePromptOverhead(systemPrompt, []),
    tools: eagerTools
      .map((tool) => ({ name: tool.name, tokens: estimatePromptOverhead('', [tool]) }))
      .sort((a, b) => b.tokens - a.tokens),
    totalTokens,
    minimumWindow: minimumContextWindowFor(totalTokens),
    searchesForTools: shouldSearchTools(config.model.contextWindow ?? 0, totalTokens),
  }
}
