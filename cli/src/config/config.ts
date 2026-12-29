/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Typed, versioned persistence for CLI provider profiles. */

import { randomUUID } from 'node:crypto'
import { builtinModels as piBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import { isBuiltinProvider } from '../agent/types.ts'
import type { BuiltinProvider } from '../agent/types.ts'
import { hasExactKeys, isNonblankString, isRecord, parseJson, uuidPattern } from '../lib/json.ts'
import { readFileOrNull, withSecureFileLock, writeSecureFile } from '../lib/secure-fs.ts'
import { createStateError } from '../lib/state-error.ts'
import { defaultModelId as bundledDefaultModelId } from '../../../shared/defaults/models.ts'
import { configPath } from '../paths.ts'
import { isContextWindow } from '../provider-runtime/context-window.ts'
import type { ByokProfile, CliConfig } from '../provider-runtime/types.ts'

export type { CliConfig } from '../provider-runtime/types.ts'

/** Historical single-provider file shape accepted only for on-disk migration. */
export type LegacyCliConfig =
  | { readonly provider: 'openai-compat'; readonly model: string; readonly apiKey?: string; readonly baseUrl: string }
  | { readonly provider: BuiltinProvider; readonly model: string; readonly apiKey?: string }

/** `rewritten` is the canonical file contents when the read migrated them, else null. */
type ParsedConfig = { readonly config: CliConfig; readonly rewritten: string | null }
const serialize = (config: object): string => `${JSON.stringify(config, null, 2)}\n`
const observedConfigContents = new Map<string, string | null>()

const baseProfileKeys = ['id', 'label', 'defaultModel', 'apiKey', 'credentialStatus', 'provider'] as const

/**
 * The keys this CLI knows at each level of the current file. A newer CLI may add keys under version 4, so
 * an older one ignores keys it does not know and writes them back unchanged when it saves, instead of
 * rejecting the whole file or deleting the newer CLI's settings. Keys it does know stay strict.
 */
const knownConfigKeys = new Set(['version', 'activeProviderId', 'thunderbolt', 'providers'])
const knownThunderboltKeys = new Set(['defaultModelId'])
const knownProfileKeys = new Set<string>([...baseProfileKeys, 'modelApi', 'baseUrl', 'contextWindow'])

/** Splits a record into the keys this CLI knows and the ones it must carry through untouched. */
const partitionKeys = (
  value: Readonly<Record<string, unknown>>,
  known: ReadonlySet<string>,
): { readonly known: Record<string, unknown>; readonly unknown: Record<string, unknown> } => {
  const entries = Object.entries(value)
  return {
    known: Object.fromEntries(entries.filter(([key]) => known.has(key))),
    unknown: Object.fromEntries(entries.filter(([key]) => !known.has(key))),
  }
}
const isV3CredentialStatus = (status: unknown): status is ByokProfile['credentialStatus'] =>
  status === 'authenticated' || status === 'not-authenticated' || status === 'authentication-required'

/** Reconstructs one strict versioned BYOK profile from untrusted JSON, ignoring keys it does not know. */
const parseByokProfile = (raw: unknown): ByokProfile | null => {
  if (!isRecord(raw)) return null
  const value = partitionKeys(raw, knownProfileKeys).known
  if (!isNonblankString(value.id) || value.id === 'thunderbolt') return null
  if (!isNonblankString(value.label) || !isNonblankString(value.defaultModel)) return null
  if (!isNonblankString(value.provider)) return null
  if (value.apiKey !== null && typeof value.apiKey !== 'string') return null
  if (!isV3CredentialStatus(value.credentialStatus)) return null

  if (isBuiltinProvider(value.provider)) {
    const modelApi = value.modelApi
    if (value.provider === 'fireworks') {
      if (modelApi === undefined) {
        if (!hasExactKeys(value, baseProfileKeys)) return null
      } else {
        if (modelApi !== 'anthropic-messages' && modelApi !== 'openai-completions') return null
        if (!hasExactKeys(value, [...baseProfileKeys, 'modelApi'])) return null
      }
    } else if (!hasExactKeys(value, baseProfileKeys)) return null
    const base = {
      id: value.id,
      label: value.label,
      defaultModel: value.defaultModel,
      apiKey: value.apiKey,
      credentialStatus: value.credentialStatus,
    }
    if (value.provider === 'fireworks') {
      const fireworksModelApi =
        modelApi === 'anthropic-messages' || modelApi === 'openai-completions' ? modelApi : undefined
      return { ...base, provider: 'fireworks', ...(fireworksModelApi && { modelApi: fireworksModelApi }) }
    }
    return { ...base, provider: value.provider }
  }

  if (value.provider !== 'openai-compat' || !isNonblankString(value.baseUrl)) return null
  const contextWindow = value.contextWindow
  if (contextWindow !== undefined && !isContextWindow(contextWindow)) return null
  const compatKeys = contextWindow === undefined ? ['baseUrl'] : ['baseUrl', 'contextWindow']
  if (!hasExactKeys(value, [...baseProfileKeys, ...compatKeys])) return null
  return {
    id: value.id,
    label: value.label,
    provider: 'openai-compat',
    baseUrl: value.baseUrl,
    defaultModel: value.defaultModel,
    apiKey: value.apiKey,
    credentialStatus: value.credentialStatus,
    ...(contextWindow !== undefined && { contextWindow }),
  }
}

/** Adds exact Fireworks protocol metadata when known, or requires repair when it cannot be inferred. */
const migrateFireworksProfile = (profile: ByokProfile): ByokProfile => {
  if (profile.provider !== 'fireworks' || profile.modelApi !== undefined) return profile
  const api = piBuiltinModels().getModel('fireworks', profile.defaultModel)?.api
  if (api === 'anthropic-messages') return { ...profile, modelApi: 'anthropic-messages' }
  if (api === 'openai-completions') return { ...profile, modelApi: 'openai-completions' }
  return { ...profile, credentialStatus: 'authentication-required' }
}

/** Reconstructs the strict config schema (a version-3 file reads the same way, see `migrateV3Config`) from untrusted JSON, ignoring keys it does not know. */
const parseConfig = (raw: unknown, version: 3 | 4 = 4): CliConfig | null => {
  if (!isRecord(raw)) return null
  const value = partitionKeys(raw, knownConfigKeys).known
  if (!hasExactKeys(value, ['version', 'activeProviderId', 'thunderbolt', 'providers'])) return null
  if (value.version !== version || !isRecord(value.thunderbolt)) return null
  const thunderbolt = partitionKeys(value.thunderbolt, knownThunderboltKeys).known
  const savedModelId = thunderbolt.defaultModelId
  if (savedModelId !== undefined && (typeof savedModelId !== 'string' || !uuidPattern.test(savedModelId))) return null
  if (value.activeProviderId !== null && !isNonblankString(value.activeProviderId)) return null
  if (!Array.isArray(value.providers)) return null

  const providers: ByokProfile[] = []
  for (const candidate of value.providers) {
    const profile = parseByokProfile(candidate)
    if (profile === null) return null
    providers.push(profile)
  }

  const providerIds = new Set(providers.map((profile) => profile.id))
  if (providerIds.size !== providers.length) return null
  if (
    value.activeProviderId !== null &&
    value.activeProviderId !== 'thunderbolt' &&
    !providerIds.has(value.activeProviderId)
  ) {
    return null
  }

  return {
    version: 4,
    activeProviderId: value.activeProviderId,
    thunderbolt: savedModelId === undefined ? {} : { defaultModelId: savedModelId },
    providers,
  }
}

/**
 * Adds back the keys this CLI does not know from the file it last read, so saving never deletes a
 * newer CLI's settings. A profile's unknown keys follow its id; a removed profile takes them with it.
 */
const withCarriedUnknownKeys = (config: CliConfig, previousContents: string | null | undefined): object => {
  if (!previousContents) return config
  const previous: unknown = JSON.parse(previousContents)
  if (!isRecord(previous)) return config
  const previousProfiles = new Map(
    (Array.isArray(previous.providers) ? previous.providers : [])
      .filter(isRecord)
      .map((profile) => [profile.id, profile]),
  )
  const previousThunderbolt = isRecord(previous.thunderbolt) ? previous.thunderbolt : {}
  return {
    ...partitionKeys(previous, knownConfigKeys).unknown,
    ...config,
    thunderbolt: { ...partitionKeys(previousThunderbolt, knownThunderboltKeys).unknown, ...config.thunderbolt },
    providers: config.providers.map((profile) => {
      const previousProfile = previousProfiles.get(profile.id)
      return previousProfile ? { ...partitionKeys(previousProfile, knownProfileKeys).unknown, ...profile } : profile
    }),
  }
}

/** Reconstructs the historical single-provider config schema. */
const parseLegacyConfig = (value: unknown): LegacyCliConfig | null => {
  if (!isRecord(value) || !isNonblankString(value.provider) || !isNonblankString(value.model)) return null
  if (value.apiKey !== undefined && typeof value.apiKey !== 'string') return null
  if (value.baseUrl !== undefined && typeof value.baseUrl !== 'string') return null

  if (value.provider === 'openai-compat') {
    if (
      !isNonblankString(value.baseUrl) ||
      !hasExactKeys(
        value,
        ['provider', 'model', 'apiKey', 'baseUrl'].filter((key) => key in value),
      )
    ) {
      return null
    }
    return { provider: 'openai-compat', model: value.model, apiKey: value.apiKey, baseUrl: value.baseUrl }
  }

  if (!isBuiltinProvider(value.provider) || value.baseUrl !== undefined) return null
  const allowedKeys = value.apiKey === undefined ? ['provider', 'model'] : ['provider', 'model', 'apiKey']
  if (!hasExactKeys(value, allowedKeys)) return null
  return { provider: value.provider, model: value.model, apiKey: value.apiKey }
}

/** Converts an unvalidated historical profile into active BYOK state. */
const migrateLegacyConfig = (legacy: LegacyCliConfig): CliConfig => {
  const id = `byok-${randomUUID()}`
  const base = {
    id,
    label: legacy.provider,
    defaultModel: legacy.model,
    apiKey: legacy.apiKey ?? null,
    credentialStatus: 'not-authenticated' as const,
  }
  const profile: ByokProfile = migrateFireworksProfile(
    legacy.provider === 'openai-compat'
      ? { ...base, provider: 'openai-compat', baseUrl: legacy.baseUrl }
      : { ...base, provider: legacy.provider },
  )

  return {
    version: 4,
    activeProviderId: id,
    thunderbolt: {},
    providers: [profile],
  }
}

/**
 * Version 3 seeded the bundled default model as if the user had picked it, so it cannot be told from
 * a real pick except by value: drop it when it is the seed, keep any other id.
 */
const migrateV3Config = (config: CliConfig): CliConfig =>
  config.thunderbolt.defaultModelId === bundledDefaultModelId ? { ...config, thunderbolt: {} } : config

/** Parses JSON and differentiates invalid schemas from unsupported versions. */
const parseStoredConfig = (contents: string, path: string): ParsedConfig => {
  const parsed = parseJson(contents, createStateError('config', 'config-invalid', path))

  const current = parseConfig(parsed)
  if (current !== null) return { config: current, rewritten: null }

  const previous = parseConfig(parsed, 3)
  if (previous !== null) {
    const config = migrateV3Config(previous)
    return { config, rewritten: serialize(withCarriedUnknownKeys(config, contents)) }
  }

  if (isRecord(parsed) && typeof parsed.version === 'number') {
    if (parsed.version !== 3 && parsed.version !== 4) throw createStateError('config', 'config-version-unsupported', path)
    throw createStateError('config', 'config-invalid', path)
  }
  const legacy = parseLegacyConfig(parsed)
  if (legacy !== null) {
    const config = migrateLegacyConfig(legacy)
    return { config, rewritten: serialize(config) }
  }
  throw createStateError('config', 'config-invalid', path)
}

/** Loads strict state and atomically migrates historical single-profile state. */
export const loadConfig = (path: string = configPath()): Promise<CliConfig | null> =>
  withSecureFileLock(path, async () => {
    const contents = await readFileOrNull(path)
    if (contents === null) {
      observedConfigContents.set(path, null)
      return null
    }

    const parsed = parseStoredConfig(contents, path)
    const canonicalContents = parsed.rewritten ?? contents
    if (parsed.rewritten !== null) await writeSecureFile(path, canonicalContents)
    observedConfigContents.set(path, canonicalContents)
    return parsed.config
  })

/** Validates and atomically persists strict state. */
export const saveConfig = async (config: CliConfig, path: string = configPath()): Promise<void> => {
  const canonical = parseConfig(config)
  if (canonical === null) throw createStateError('config', 'config-invalid', path)
  await withSecureFileLock(path, async () => {
    const expectedContents = observedConfigContents.get(path)
    if (expectedContents !== undefined && (await readFileOrNull(path)) !== expectedContents) {
      throw new Error('Provider configuration changed on disk. Retry the command.')
    }
    const contents = serialize(withCarriedUnknownKeys(canonical, expectedContents))
    await writeSecureFile(path, contents)
    observedConfigContents.set(path, contents)
  })
}
