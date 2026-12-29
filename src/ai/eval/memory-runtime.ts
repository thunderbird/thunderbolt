/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import './memory-environment'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createModel, updateModel } from '@/dal/models'
import { getDb } from '@/db/database'
import { setAuthToken } from '@/lib/auth-token'
import { createClient } from '@/lib/http'
import { getLocalSetting, useLocalSettingsStore } from '@/stores/local-settings-store'
import { getModelId, localEvalModel } from './scenarios'
import { serializeArtifact } from './stats'

const providerCredential = { key: '' }

/** Select a backend and authenticate through its existing supported test-session flow. */
export const configureMemoryEval = async (): Promise<void> => {
  if (process.env.EVAL_CLOUD_URL) {
    useLocalSettingsStore.getState().setLocalSetting('cloudUrl', process.env.EVAL_CLOUD_URL)
  }
  if (process.env.EVAL_AUTH_TOKEN) {
    setAuthToken(process.env.EVAL_AUTH_TOKEN)
  }
  if (process.env.EVAL_ANONYMOUS_AUTH === '1' && !process.env.EVAL_AUTH_TOKEN) {
    const response = await createClient({ prefixUrl: getLocalSetting('cloudUrl') }).post('api/auth/sign-in/anonymous', {
      json: {},
    })
    const token = response.headers.get('set-auth-token')
    if (!token) {
      throw new Error('Anonymous eval sign-in returned no bearer token')
    }
    process.env.EVAL_AUTH_TOKEN = token
    setAuthToken(token)
  }
}

/** The local model's context window from `EVAL_LOCAL_CONTEXT_WINDOW`, or undefined to leave it unset like a new custom model. */
const localContextWindow = (): number | undefined => {
  const raw = process.env.EVAL_LOCAL_CONTEXT_WINDOW
  if (!raw) {
    return undefined
  }
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`EVAL_LOCAL_CONTEXT_WINDOW must be a positive integer, got "${raw}"`)
  }
  return value
}

/**
 * Add the opt-in local model when `EVAL_LOCAL_MODEL` names one, through the app's `custom` provider as a user would
 * add it. Ollama's OpenAI-compatible server is the default; `EVAL_LOCAL_MODEL_URL` points elsewhere, and
 * `EVAL_LOCAL_CONTEXT_WINDOW` sets the window the app sizes compaction and tool search by. Ollama ignores the key, but
 * the built-in agent offers a custom model only with one. The key is a placeholder no other value contains, since the
 * journal scrubs every apiKey value wherever it appears.
 */
const createLocalEvalModel = async (model: string): Promise<void> =>
  createModel(getDb(), {
    id: localEvalModel.id,
    name: `Local ${model}`,
    provider: 'custom',
    model,
    url: process.env.EVAL_LOCAL_MODEL_URL ?? 'http://localhost:11434/v1',
    apiKey: 'unused-local-model-key',
    contextWindow: localContextWindow(),
    enabled: 1,
    toolUsage: 1,
    isConfidential: 0,
    startWithReasoning: 0,
    supportsParallelToolCalls: 0,
  })

/**
 * Point the isolated eval DB's models at eval-only transports: Opus 5.5 through an explicitly authorized OpenRouter
 * credential, and the opt-in local model.
 */
export const configureEvalModels = async (): Promise<void> => {
  if (process.env.EVAL_LOCAL_MODEL) {
    await createLocalEvalModel(process.env.EVAL_LOCAL_MODEL)
  }
  if (!process.env.EVAL_OPENROUTER_KEY_FILE) {
    return
  }
  const key = providerCredential.key || readFileSync(process.env.EVAL_OPENROUTER_KEY_FILE, 'utf8').trim()
  providerCredential.key = key
  if (!key) {
    throw new Error('The authorized OpenRouter credential file is empty')
  }
  await updateModel(getDb(), getModelId('opus'), {
    provider: 'openrouter',
    model: 'anthropic/claude-opus-5.5',
    url: 'https://openrouter.ai/api/v1',
    apiKey: key,
    providerConnectionId: null,
  })
}

/** Redact both backend and authorized provider credentials from every memory-eval artifact. */
export const serializeMemoryEvalArtifact = (value: unknown): string =>
  serializeArtifact(value, [process.env.EVAL_AUTH_TOKEN ?? '', providerCredential.key])

/** Fingerprint the memory/tool implementation, including new uncommitted files, alongside the base revision. */
export const getMemoryEvalVersion = (): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        [
          '../../memory/instructions.ts',
          '../../memory/context.ts',
          '../../memory/tools.ts',
          '../../memory/access.ts',
          '../../memory/providers.ts',
          '../../memory/selection.ts',
          '../../memory/revision.ts',
          '../../memory/mcp-access.ts',
          '../../lib/mcp-client-identity.ts',
          '../../memory/limits.ts',
          '../../memory/compact.ts',
          '../../dal/memories.ts',
          '../../session-history/tools.ts',
          '../../session-history/limits.ts',
          '../prompt.ts',
          '../fetch.ts',
          '../../acp/built-in-adapter.ts',
          './memory-scenarios.ts',
        ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8')),
      ),
    )
    .digest('hex')
