/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCommandSyntax } from '../cli.ts'
import { deleteThunderboltHome } from '../local-data.ts'
import { runCli, type RunCliDependencies } from '../index.ts'
import { runProviderManager } from '../provider-runtime/manager.ts'
import type {
  AccountFetch,
  CliAuth,
  ProviderManagerIO,
  ProviderRuntime,
  ProviderSnapshot,
} from '../provider-runtime/types.ts'
import { createAccountActions } from './account-client.ts'
import { storeAuthConfig } from './token-store.ts'

const previousHome = process.env.THUNDERBOLT_HOME
let home: string

const auth: CliAuth = {
  version: 2,
  backendUrl: 'https://api.test/v1',
  deviceId: 'cli-00000000-0000-4000-8000-000000000001',
  userCacheSecret: 'ab'.repeat(32),
  registration: 'registered',
  bearer: 'stored.signed.jwt',
}

const snapshot: ProviderSnapshot = {
  revision: 0,
  activeProviderId: null,
  thunderbolt: { status: 'authenticated', defaultModelId: 'default' },
  providers: [],
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'tb-logout-data-'))
  process.env.THUNDERBOLT_HOME = home
  await storeAuthConfig(auth)
  await writeFile(join(home, 'e2ee-keys.json'), '{}')
  await writeFile(join(home, 'config.json'), '{"version":2}')
  await mkdir(join(home, 'db'))
  await writeFile(join(home, 'db', 'history.db'), 'x')
  await mkdir(join(home, 'acp', 'sessions'), { recursive: true })
  await mkdir(join(home, 'iroh'))
  await mkdir(join(home, 'lib', 'v1-abc'), { recursive: true })
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.THUNDERBOLT_HOME
  else process.env.THUNDERBOLT_HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

const listHome = async (): Promise<string[]> => (await readdir(home)).sort()

/** A runtime whose logout runs the real account action against a fixed response status. */
const accountRuntime = (status: number): ProviderRuntime => {
  const fetchFn: AccountFetch = async () => new Response(null, { status })
  const actions = createAccountActions({ backendUrl: auth.backendUrl, metadata: { deviceName: 'Test' }, fetchFn })
  return {
    snapshot: () => snapshot,
    prepare: async () => {
      throw new Error('prepare is not used')
    },
    manage: async (command) => {
      if (command.type === 'logout') command.onResult?.(await actions.logout(command.presentation, command.signal))
      return snapshot
    },
  }
}

const pickerIO = (choice: string | null): ProviderManagerIO => ({
  choose: async () => choice,
  readText: async () => null,
  readSecret: async () => null,
  write: () => {},
  showVerification: () => {},
  showStatus: () => {},
})

describe('/logout local data', () => {
  it('Leave removes the key file and sign-in and keeps everything else', async () => {
    const outcome = await runProviderManager(pickerIO('leave'), accountRuntime(204), 'logout')

    expect(outcome).toEqual({ kind: 'handled' })
    expect(await listHome()).toEqual(['acp', 'config.json', 'db', 'iroh', 'lib'])
  })

  it('Delete removes the key file and sign-in, then exits asking for the rest to be deleted', async () => {
    const outcome = await runProviderManager(pickerIO('delete'), accountRuntime(204), 'logout')

    expect(outcome).toEqual({ kind: 'exit', deleteLocalData: true })
    expect(existsSync(join(home, 'auth.json'))).toBeFalse()
    expect(existsSync(join(home, 'e2ee-keys.json'))).toBeFalse()
  })

  it('Cancel changes nothing', async () => {
    const before = await listHome()

    const outcome = await runProviderManager(pickerIO(null), accountRuntime(204), 'logout')

    expect(outcome).toEqual({ kind: 'handled' })
    expect(await listHome()).toEqual(before)
  })

  it.each(['leave', 'delete'])('a failed remote logout removes nothing (%s)', async (choice) => {
    const before = await listHome()

    await expect(runProviderManager(pickerIO(choice), accountRuntime(500), 'logout')).rejects.toThrow()

    expect(await listHome()).toEqual(before)
  })

  it('standalone `thunderbolt logout` with Delete removes the whole home directory', async () => {
    const messages: string[] = []
    const unused = async (): Promise<never> => {
      throw new Error('not used by logout')
    }
    const dependencies: RunCliDependencies = {
      runAgent: unused,
      runAcpServe: unused,
      runBridge: unused,
      runIrohBridge: unused,
      runIrohConnect: unused,
      runIrohAdmin: unused,
      runDbCheck: unused,
      runUpdateCommand: unused,
      offerUpdate: unused,
      parseCommandSyntax: (argv) => parseCommandSyntax(argv, '/repo'),
      createProviderRuntime: async () => accountRuntime(204),
      createTerminalIO: () => ({
        isTTY: false,
        signal: new AbortController().signal,
        readLine: async () => null,
        readSecret: async () => null,
        write: () => {},
        ask: async () => 'deny',
        close: () => {},
      }),
      createPlainProviderManagerIO: () => pickerIO('delete'),
      runProviderManager,
      log: (text) => messages.push(text),
      removeLocalData: () => deleteThunderboltHome({ THUNDERBOLT_HOME: home }),
      writeError: () => {},
      setExitCode: () => {},
    }

    await runCli(['logout'], dependencies)

    expect(existsSync(home)).toBeFalse()
    expect(messages).toEqual([`Logged out and deleted all Thunderbolt data from this computer (${home}).`])
  })
})
