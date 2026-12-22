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

import { parseSkillTokens } from '../../../shared/agent-core/skills.ts'
import { createHarnessCompaction, estimatePromptOverhead } from '../../../shared/agent-core/compaction.ts'
import { isReasoningEffort } from '../../../shared/reasoning-effort.ts'
import { AgentHarness, InMemorySessionRepo, toError } from '@earendil-works/pi-agent-core'
import type { AgentTool, Session } from '@earendil-works/pi-agent-core'
import { createModels } from '@earendil-works/pi-ai'
import { createBashTool, createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent'
import { createPiHarnessRuntime, installPreparedBinding } from '../provider-runtime/harness-runtime.ts'
import type { HarnessRuntime, PreparedPiBinding } from '../provider-runtime/types.ts'
import { cleanupFailure, collectCleanupErrors } from './cleanup-errors.ts'
import { configureNativeWebSearch } from './model.ts'
import { guardSecretPaths } from './secret-paths.ts'
import { createSkillTool } from './skill-tool.ts'
import { buildSystemPrompt } from './system-prompt.ts'
import { defaultThinkingLevel, type HarnessConfig } from './types.ts'
import { createWorkspaceTools } from './workspace-jail.ts'
import { createWebFetchTool } from './webfetch.ts'

/** Build complete toolset shared by local CLI and ACP-served harnesses. */
export const createHarnessTools = (
  config: Pick<HarnessConfig, 'cwd' | 'workspaceRoot' | 'skills'>,
  home?: string,
): AgentTool[] => {
  const codingTools = guardSecretPaths(
    config.workspaceRoot
      ? createWorkspaceTools(config.workspaceRoot)
      : [
          createBashTool(config.cwd),
          createReadTool(config.cwd),
          createWriteTool(config.cwd),
          createEditTool(config.cwd),
        ],
    config.workspaceRoot ?? config.cwd,
    home,
  )
  const skillTools = config.skills ? [createSkillTool(config.skills)] : []
  return [...codingTools, createWebFetchTool(), ...skillTools]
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
      savedLevel === 'off' || (isReasoningEffort(savedLevel) && savedLevel !== 'none') ? savedLevel : (config.thinking ?? defaultThinkingLevel)
    const models = createModels()
    installPreparedBinding(models, binding)
    const tools = createHarnessTools(config)
    // Pi applies a before_agent_start prompt to the first model call only and rebuilds from this
    // function before every later tool step, so the run's skill instructions live in the closure.
    let runSkillInstructions: readonly string[] = []
    const systemPromptFor = (): string =>
      [
        buildSystemPrompt({
          cwd: config.cwd,
          modelId: config.announceModel ? binding.wireModel : undefined,
          bashEnabled: tools.some((tool) => tool.name === 'bash'),
          skills: config.skills?.(),
          skillToolEnabled: tools.some((tool) => tool.name === 'skill'),
        }),
        ...runSkillInstructions,
      ].join('\n\n')
    const harness = new AgentHarness({
      session: activeSession,
      models,
      model: binding.piModel,
      tools,
      activeToolNames: tools.map((tool) => tool.name),
      thinkingLevel,
      systemPrompt: systemPromptFor,
    })
    const unsubscribeWebSearch = harness.on('before_provider_payload', ({ model: requestModel, payload }) => ({
      payload: configureNativeWebSearch(requestModel, payload),
    }))
    const { resolveSkillToken } = config
    const unsubscribeSkills = resolveSkillToken
      ? harness.on('before_agent_start', ({ prompt }) => {
          runSkillInstructions = parseSkillTokens(prompt, resolveSkillToken).systemMessages
          return { systemPrompt: systemPromptFor() }
        })
      : undefined
    return await createPiHarnessRuntime({
      harness,
      models,
      binding,
      compaction: createHarnessCompaction(harness, activeSession),
      overheadTokens: () => estimatePromptOverhead(systemPromptFor(), tools),
      session: activeSession,
      cleanupHarness: async () => {
        const errors = await collectCleanupErrors([
          unsubscribeWebSearch,
          ...(unsubscribeSkills ? [unsubscribeSkills] : []),
        ])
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
