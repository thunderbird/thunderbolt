/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Assembles the Pi `AgentHarness` — the spine that lets the CLI talk to the
 * selected model provider. It opens an in-memory session, resolves the model,
 * and registers coding tools bound to the working directory (real bash +
 * filesystem). Workspace-root harnesses omit bash because arbitrary shell
 * commands cannot be confined to that workspace. Context compaction reuses the
 * app's session-backed implementation, so both agents summarize the same way.
 */

import { createHarnessCompaction } from '../../../shared/agent-core/compaction.ts'
import { isReasoningEffort } from '../../../shared/reasoning-effort.ts'
import { AgentHarness, InMemorySessionRepo, toError } from '@earendil-works/pi-agent-core'
import type { AgentTool, Session } from '@earendil-works/pi-agent-core'
import { createModels } from '@earendil-works/pi-ai'
import { createBashTool, createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent'
import { createPiHarnessRuntime, installPreparedBinding } from '../provider-runtime/harness-runtime.ts'
import type { HarnessRuntime, PreparedPiBinding } from '../provider-runtime/types.ts'
import { cleanupFailure, collectCleanupErrors } from './cleanup-errors.ts'
import { configureNativeWebSearch } from './model.ts'
import { createSkillTool } from './skill-tool.ts'
import { buildSystemPrompt } from './system-prompt.ts'
import type { HarnessConfig } from './types.ts'
import { createWorkspaceTools } from './workspace-jail.ts'
import { createWebFetchTool } from './webfetch.ts'

/** Build complete toolset shared by local CLI and ACP-served harnesses. */
export const createHarnessTools = (config: Pick<HarnessConfig, 'cwd' | 'workspaceRoot' | 'skills'>): AgentTool[] => {
  const codingTools = config.workspaceRoot
    ? createWorkspaceTools(config.workspaceRoot)
    : [createBashTool(config.cwd), createReadTool(config.cwd), createWriteTool(config.cwd), createEditTool(config.cwd)]
  const skillTools = config.skills?.length ? [createSkillTool(config.skills)] : []
  return [...codingTools, createWebFetchTool(), ...skillTools]
}

/**
 * Estimate the tokens a request spends on the system prompt and tool schemas,
 * at roughly three characters per token. Compaction counts this until the
 * provider reports real usage, and can never summarize it away.
 */
export const estimatePromptOverhead = (systemPrompt: string, tools: readonly AgentTool[]): number => {
  const schemas = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  return Math.ceil((systemPrompt.length + JSON.stringify(schemas).length) / 3)
}

/** Build the sole live runtime from a prepared provider binding. */
export const createHarnessRuntime = async (
  config: HarnessConfig,
  binding: PreparedPiBinding,
  session?: Session,
): Promise<HarnessRuntime> => {
  try {
    const activeSession = session ?? (await new InMemorySessionRepo().create({}))
    const savedThinking = (await activeSession.getBranch()).findLast((entry) => entry.type === 'thinking_level_change')
    const savedLevel = savedThinking?.type === 'thinking_level_change' ? savedThinking.thinkingLevel : undefined
    const thinkingLevel =
      savedLevel === 'off' || (isReasoningEffort(savedLevel) && savedLevel !== 'none') ? savedLevel : config.thinking
    const models = createModels()
    installPreparedBinding(models, binding)
    const tools = createHarnessTools(config)
    const systemPrompt = buildSystemPrompt({
      cwd: config.cwd,
      modelId: config.announceModel ? binding.wireModel : undefined,
      bashEnabled: tools.some((tool) => tool.name === 'bash'),
      skills: config.skills,
    })
    const harness = new AgentHarness({
      session: activeSession,
      models,
      model: binding.piModel,
      tools,
      activeToolNames: tools.map((tool) => tool.name),
      thinkingLevel,
      systemPrompt,
    })
    const unsubscribeWebSearch = harness.on('before_provider_payload', ({ model: requestModel, payload }) => ({
      payload: configureNativeWebSearch(requestModel, payload),
    }))
    return await createPiHarnessRuntime({
      harness,
      models,
      binding,
      compaction: createHarnessCompaction(harness, activeSession),
      overheadTokens: estimatePromptOverhead(systemPrompt, tools),
      cleanupHarness: async () => {
        const errors = await collectCleanupErrors([unsubscribeWebSearch])
        if (errors.length > 0) throw cleanupFailure('Harness cleanup failed.', errors)
      },
    })
  } catch (error) {
    const cleanupErrors = await collectCleanupErrors([() => binding.dispose()])
    const failure = toError(error)
    if (cleanupErrors.length > 0) throw cleanupFailure(failure.message, [failure, ...cleanupErrors])
    throw error
  }
}
