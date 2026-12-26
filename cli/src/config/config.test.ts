/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, test } from 'bun:test'
import { defaultModelId } from '../../../shared/defaults/models.ts'
import { childProcessBarrierModuleUrl, spawnBarrierChild } from '../lib/child-process-test-barrier.ts'
import type { CliConfig } from '../provider-runtime/types.ts'
import { loadConfig, saveConfig } from './config.ts'

const tempDirs: string[] = []
const configModuleUrl = new URL('./config.ts', import.meta.url).href

/** Allocates one nested config path and tracks its temp root for cleanup. */
const temporaryConfigPath = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), 'thunderbolt-config-'))
  tempDirs.push(dir)
  return join(dir, 'state', 'config.json')
}

/** Writes user-edited config text after creating its parent directory. */
const writeRawConfig = async (path: string, contents: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

/** Starts one independent config writer that loads before waiting at the shared barrier. */
const spawnConfigWriter = (path: string, activeProviderId: string) =>
  spawnBarrierChild(
    `
      import { waitForParentRelease } from ${JSON.stringify(childProcessBarrierModuleUrl)}
      import { loadConfig, saveConfig } from ${JSON.stringify(configModuleUrl)}
      const [path, activeProviderId] = process.argv.slice(1)
      const config = await loadConfig(path)
      if (config === null) throw new Error('missing config')
      await waitForParentRelease()
      try {
        await saveConfig({ ...config, activeProviderId: activeProviderId === 'null' ? null : activeProviderId }, path)
        console.log('saved')
      } catch (error) {
        console.log(error instanceof Error ? error.message : String(error))
      }
    `,
    [path, activeProviderId],
  )

/** Creates a representative valid config. */
const createConfig = (): CliConfig => ({
  version: 4,
  activeProviderId: 'profile-openai',
  thunderbolt: { defaultModelId },
  providers: [
    {
      id: 'profile-openai',
      label: 'Work OpenAI',
      provider: 'openai',
      defaultModel: 'gpt-5.6-sol',
      apiKey: 'secret',
      credentialStatus: 'authenticated',
    },
  ],
})

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('CLI config persistence', () => {
  test('roundtrips the strict versioned config through the canonical API', async () => {
    const path = await temporaryConfigPath()
    const config = createConfig()

    await saveConfig(config, path)

    expect(await loadConfig(path)).toEqual(config)
  })

  test('roundtrips an empty thunderbolt config without inventing a model', async () => {
    const path = await temporaryConfigPath()
    const config = { ...createConfig(), thunderbolt: {} }

    await saveConfig(config, path)

    expect((await loadConfig(path))?.thunderbolt).toEqual({})
  })

  test('rejects one of two cross-process writers that loaded the same predecessor', async () => {
    const path = await temporaryConfigPath()
    await saveConfig(createConfig(), path)
    const writers = await Promise.all([spawnConfigWriter(path, 'thunderbolt'), spawnConfigWriter(path, 'null')])
    writers.forEach((writer) => writer.release())

    const outputs = await Promise.all(writers.map((writer) => writer.result()))
    expect(outputs.sort()).toEqual(['Provider configuration changed on disk. Retry the command.', 'saved'])
    const persisted = await loadConfig(path)
    if (persisted === null) throw new Error('one config writer must persist')
    expect(['thunderbolt', null]).toContain(persisted.activeProviderId)
  })

  test('roundtrips Fireworks protocol metadata only on Fireworks profiles', async () => {
    const path = await temporaryConfigPath()
    const fireworks: CliConfig = {
      ...createConfig(),
      activeProviderId: 'profile-fireworks',
      providers: [
        {
          id: 'profile-fireworks',
          label: 'Fireworks',
          provider: 'fireworks',
          defaultModel: 'future-fireworks-model',
          modelApi: 'openai-completions',
          apiKey: 'secret',
          credentialStatus: 'authenticated',
        },
      ],
    }

    await saveConfig(fireworks, path)
    expect(await loadConfig(path)).toEqual(fireworks)

    const invalidPath = await temporaryConfigPath()
    await writeRawConfig(
      invalidPath,
      JSON.stringify({
        ...createConfig(),
        providers: [{ ...createConfig().providers[0], modelApi: 'openai-completions' }],
      }),
    )
    await expect(loadConfig(invalidPath)).rejects.toMatchObject({ code: 'config-invalid' })
  })

  test('roundtrips a context window only on OpenAI-compatible profiles', async () => {
    const path = await temporaryConfigPath()
    const compatProfile = {
      id: 'profile-local',
      label: 'Local',
      provider: 'openai-compat',
      baseUrl: 'http://localhost:11434/v1',
      defaultModel: 'llama3.3',
      apiKey: null,
      credentialStatus: 'not-authenticated',
    } as const
    const withWindows: CliConfig = {
      ...createConfig(),
      activeProviderId: 'profile-local',
      providers: [{ ...compatProfile, contextWindow: 32_768 }],
    }

    await saveConfig(withWindows, path)
    expect(await loadConfig(path)).toEqual(withWindows)

    const invalidProfiles = [
      { ...createConfig().providers[0], contextWindow: 32_768 },
      { ...compatProfile, contextWindow: 0 },
      { ...compatProfile, contextWindow: 1.5 },
      { ...compatProfile, contextWindow: '32768' },
      { ...compatProfile, contextWindow: null },
    ]
    for (const profile of invalidProfiles) {
      const invalidPath = await temporaryConfigPath()
      await writeRawConfig(invalidPath, JSON.stringify({ ...createConfig(), providers: [profile] }))
      await expect(loadConfig(invalidPath)).rejects.toMatchObject({ code: 'config-invalid' })
    }
  })

  test('loads an OpenAI-compatible profile saved before context windows existed', async () => {
    const path = await temporaryConfigPath()
    const legacyShape: CliConfig = {
      ...createConfig(),
      activeProviderId: 'profile-local',
      providers: [
        {
          id: 'profile-local',
          label: 'Local',
          provider: 'openai-compat',
          baseUrl: 'http://localhost:11434/v1',
          defaultModel: 'llama3.3',
          apiKey: null,
          credentialStatus: 'not-authenticated',
        },
      ],
    }

    await writeRawConfig(path, JSON.stringify(legacyShape))
    expect(await loadConfig(path)).toEqual(legacyShape)
  })

  describe('keys a newer CLI added', () => {
    /** A v3 file as a newer CLI might write it: unknown keys at every level, on two profiles. */
    const newerFile = () => ({
      ...createConfig(),
      telemetryOptIn: true,
      thunderbolt: { defaultModelId, preferredRegion: 'eu' },
      providers: [
        { ...createConfig().providers[0], reasoningDefault: 'high' },
        {
          id: 'profile-local',
          label: 'Local',
          provider: 'openai-compat',
          baseUrl: 'http://localhost:11434/v1',
          defaultModel: 'llama3.3',
          apiKey: null,
          credentialStatus: 'not-authenticated',
          keepAlive: '5m',
        },
      ],
    })

    test('loads the file, ignoring the keys this CLI does not know', async () => {
      const path = await temporaryConfigPath()
      await writeRawConfig(path, JSON.stringify(newerFile()))

      expect(await loadConfig(path)).toEqual({
        ...createConfig(),
        providers: [
          createConfig().providers[0],
          {
            id: 'profile-local',
            label: 'Local',
            provider: 'openai-compat',
            baseUrl: 'http://localhost:11434/v1',
            defaultModel: 'llama3.3',
            apiKey: null,
            credentialStatus: 'not-authenticated',
          },
        ],
      })
    })

    test('writes them back unchanged when saving, so the newer CLI keeps its settings', async () => {
      const path = await temporaryConfigPath()
      await writeRawConfig(path, JSON.stringify(newerFile()))
      const loaded = await loadConfig(path)
      if (loaded === null) throw new Error('missing config')

      await saveConfig({ ...loaded, activeProviderId: 'profile-local' }, path)

      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ ...newerFile(), activeProviderId: 'profile-local' })
    })

    test('drops a removed profile together with its unknown keys', async () => {
      const path = await temporaryConfigPath()
      await writeRawConfig(path, JSON.stringify(newerFile()))
      const loaded = await loadConfig(path)
      if (loaded === null) throw new Error('missing config')

      await saveConfig({ ...loaded, providers: loaded.providers.filter(({ id }) => id !== 'profile-local') }, path)

      const saved = JSON.parse(await readFile(path, 'utf8'))
      expect(saved.providers).toEqual([newerFile().providers[0]])
      expect(saved.telemetryOptIn).toBe(true)
    })

    test('still rejects a key it knows in a place it does not belong', async () => {
      const path = await temporaryConfigPath()
      const original = JSON.stringify({ ...newerFile(), providers: [{ ...createConfig().providers[0], baseUrl: 'x' }] })
      await writeRawConfig(path, original)

      await expect(loadConfig(path)).rejects.toMatchObject({ code: 'config-invalid' })
      expect(await readFile(path, 'utf8')).toBe(original)
    })
  })

  test('writes config owner-only with mode 0600', async () => {
    const path = await temporaryConfigPath()

    await saveConfig(createConfig(), path)

    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  test('returns null for a missing file', async () => {
    expect(await loadConfig(await temporaryConfigPath())).toBeNull()
  })

  test('rejects malformed JSON without changing its bytes', async () => {
    const path = await temporaryConfigPath()
    const original = '{not-json'
    await writeRawConfig(path, original)

    await expect(loadConfig(path)).rejects.toMatchObject({
      code: 'config-invalid',
    })
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  test('rejects invalid v3 schemas without changing their bytes', async () => {
    const path = await temporaryConfigPath()
    const original = `${JSON.stringify({ ...createConfig(), providers: [{ id: 'incomplete' }] })}\n`
    await writeRawConfig(path, original)

    await expect(loadConfig(path)).rejects.toMatchObject({ code: 'config-invalid' })
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  test('rejects a non-UUID managed default model without changing its bytes', async () => {
    const path = await temporaryConfigPath()
    const original = `${JSON.stringify({ ...createConfig(), thunderbolt: { defaultModelId: 'not-a-uuid' } })}\n`
    await writeRawConfig(path, original)

    await expect(loadConfig(path)).rejects.toMatchObject({ code: 'config-invalid' })
    expect(await readFile(path, 'utf8')).toBe(original)
  })

  test('loads a config that saved no managed default model', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(path, `${JSON.stringify({ ...createConfig(), thunderbolt: {} })}\n`)

    const loaded = await loadConfig(path)

    expect(loaded?.thunderbolt).toEqual({})
  })

  test('rejects future versions without changing their bytes', async () => {
    const path = await temporaryConfigPath()
    const original = `${JSON.stringify({ ...createConfig(), version: 5 })}\n`
    await writeRawConfig(path, original)

    await expect(loadConfig(path)).rejects.toMatchObject({
      code: 'config-version-unsupported',
    })
    expect(await readFile(path, 'utf8')).toBe(original)
  })
})

describe('version 3 CLI config migration', () => {
  const v3 = (defaultModelId: string) => ({
    ...createConfig(),
    version: 3,
    thunderbolt: { defaultModelId, futureKey: 1 },
  })

  test('drops the seeded bundled default so the org default applies, and saves version 4', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(path, `${JSON.stringify(v3(defaultModelId))}\n`)

    const loaded = await loadConfig(path)

    expect(loaded).toMatchObject({ version: 4, thunderbolt: {} })
    const saved = JSON.parse(await readFile(path, 'utf8'))
    expect(saved.version).toBe(4)
    expect(saved.thunderbolt).toEqual({ futureKey: 1 })
  })

  test('keeps a saved pick that is not the bundled default', async () => {
    const path = await temporaryConfigPath()
    const picked = '00000000-0000-4000-8000-000000000001'
    await writeRawConfig(path, `${JSON.stringify(v3(picked))}\n`)

    const loaded = await loadConfig(path)

    expect(loaded?.thunderbolt.defaultModelId).toBe(picked)
    expect(JSON.parse(await readFile(path, 'utf8')).version).toBe(4)
  })
})

describe('legacy CLI config migration', () => {
  test('migrates a saved-key built-in profile as active and not-authenticated', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(path, JSON.stringify({ provider: 'openai', model: 'gpt-5.6-sol', apiKey: 'stored-key' }))

    const migrated = await loadConfig(path)
    const profile = migrated?.providers[0]

    expect(migrated).toMatchObject({ version: 4, thunderbolt: {} })
    expect(migrated?.thunderbolt.defaultModelId).toBeUndefined()
    expect(migrated?.activeProviderId).toBe(profile?.id)
    expect(profile).toMatchObject({
      provider: 'openai',
      defaultModel: 'gpt-5.6-sol',
      apiKey: 'stored-key',
      credentialStatus: 'not-authenticated',
    })
    expect(await loadConfig(path)).toEqual(migrated)
  })

  test('migrates a dedicated-environment built-in profile without treating it as validated', async () => {
    const path = await temporaryConfigPath()
    const previousKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'environment-key'
    await writeRawConfig(path, JSON.stringify({ provider: 'anthropic', model: 'claude-opus-4-8' }))

    try {
      const migrated = await loadConfig(path)
      const profile = migrated?.providers[0]

      expect(profile).toMatchObject({
        provider: 'anthropic',
        apiKey: null,
        credentialStatus: 'not-authenticated',
      })
      expect(migrated?.activeProviderId).toBe(profile?.id)
    } finally {
      if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = previousKey
    }
  })

  test('migrates an OpenAI-compatible profile with its stored key and endpoint', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(
      path,
      JSON.stringify({
        provider: 'openai-compat',
        model: 'local-model',
        apiKey: 'compat-key',
        baseUrl: 'http://localhost:11434/v1',
      }),
    )

    const migrated = await loadConfig(path)
    const profile = migrated?.providers[0]

    expect(profile).toMatchObject({
      provider: 'openai-compat',
      defaultModel: 'local-model',
      apiKey: 'compat-key',
      baseUrl: 'http://localhost:11434/v1',
      credentialStatus: 'not-authenticated',
    })
    expect(migrated?.activeProviderId).toBe(profile?.id)
  })

  test('migrates a keyless profile as active and not-authenticated', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(path, JSON.stringify({ provider: 'google', model: 'gemini-test' }))

    const migrated = await loadConfig(path)
    const profile = migrated?.providers[0]

    expect(profile).toMatchObject({
      provider: 'google',
      defaultModel: 'gemini-test',
      apiKey: null,
      credentialStatus: 'not-authenticated',
    })
    expect(migrated?.activeProviderId).toBe(profile?.id)
  })

  test('keeps an unknown legacy Fireworks model active but requires protocol repair', async () => {
    const path = await temporaryConfigPath()
    await writeRawConfig(
      path,
      JSON.stringify({ provider: 'fireworks', model: 'future-fireworks-model', apiKey: 'legacy-key' }),
    )

    const migrated = await loadConfig(path)
    const migratedProfile = migrated?.providers[0]

    expect(migratedProfile).toMatchObject({
      provider: 'fireworks',
      defaultModel: 'future-fireworks-model',
      credentialStatus: 'authentication-required',
    })
    expect(migratedProfile).not.toHaveProperty('modelApi')
    expect(migrated?.activeProviderId).toBe(migratedProfile?.id)
  })
})
