/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Print the built-in agent's fixed prompt and tool overhead, split by part, for
 * one model, and whether a send on it would search for tools. Makes no model call.
 *
 *   bun run eval:tool-overhead
 *   EVAL_MODELS=local EVAL_LOCAL_MODEL=qwen3:8b EVAL_LOCAL_CONTEXT_WINDOW=12288 bun run eval:tool-overhead
 */

import './memory-environment'
import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { configureEvalModels } from './memory-runtime'
import { getModelId } from './scenarios'
import { minimumContextWindowFor } from '../../../shared/agent-core/compaction.ts'
import { measureToolOverhead } from './tool-overhead'

await setupTestDatabase()
await configureEvalModels()
const modelName = process.env.EVAL_MODELS?.split(',')[0] ?? 'flash'
const overhead = await measureToolOverhead(getModelId(modelName), modelName)
console.log(`Model: ${modelName}, context window: ${overhead.contextWindow ?? 'unset'}`)
console.table([
  { part: 'system prompt', tokens: overhead.systemPromptTokens },
  ...overhead.tools.map(({ name, tokens }) => ({ part: `tool: ${name}`, tokens })),
])
console.log(`Total: ${overhead.totalTokens} tokens. Smallest window with room for history: ${overhead.minimumWindow}.`)
console.log(`Searches for tools: ${overhead.searchesForTools ? 'yes' : 'no'}`)
console.log(
  `Compact prompt with search note: ${overhead.compactSystemPromptTokens} tokens; with always-loaded tools and search_tools: ${overhead.compactSearchTokens} tokens (smallest window: ${minimumContextWindowFor(overhead.compactSearchTokens)}).`,
)
if (process.env.EVAL_PRINT_COMPACT_PROMPT) {
  console.log(overhead.compactPrompt)
}
await teardownTestDatabase()
process.exit(0)
