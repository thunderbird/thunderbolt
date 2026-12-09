/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import {
  createOfferUpdate,
  offerUpdate,
  runUpdateCommand,
  type OfferUpdateDependencies,
  type TerminalUpdateEnvironment,
} from './offer-update.ts'
import { installCommand, type AvailableUpdate, type UpdateCheck, type UpdateResult } from './self-update.ts'
import { AppVersionUnsupportedError } from './version-gate.ts'

const rejection = new AppVersionUnsupportedError('0.1.170')
const installedPath = '/home/me/.local/bin/thunderbolt'
const available: AvailableUpdate = {
  kind: 'available',
  from: '0.1.150',
  release: { tag: 'v0.1.200', version: '0.1.200' },
  binaryName: 'thunderbolt-cli-linux-x64',
}
const updated: UpdateResult = { kind: 'updated', from: '0.1.150', to: '0.1.200', path: installedPath }

/** Records every side effect of one prompt flow. */
const probe = (overrides: Partial<OfferUpdateDependencies> & { readonly answer?: string | null } = {}) => {
  const output: string[] = []
  const prompts: string[] = []
  const checks: (string | null)[] = []
  const installs: AvailableUpdate[] = []
  const restarts: string[] = []
  const dependencies: OfferUpdateDependencies = {
    interactive: true,
    canSelfUpdate: true,
    canRestart: true,
    readLine: async (prompt) => {
      prompts.push(prompt)
      return overrides.answer === undefined ? '' : overrides.answer
    },
    write: (text) => output.push(text),
    cancellation: new AbortController().signal,
    check: async (minVersion) => {
      checks.push(minVersion)
      return available
    },
    install: async (update) => {
      installs.push(update)
      return installedPath
    },
    restart: async (path) => {
      restarts.push(path)
      return 0
    },
    ...overrides,
  }
  return { dependencies, output: () => output.join(''), prompts, checks, installs, restarts }
}

describe('offerUpdate', () => {
  test.each([
    ['an empty answer', ''],
    ['y', 'y'],
    ['YES', 'YES'],
  ])('offers the release that satisfies the server, installs it and restarts on %s', async (_case, answer) => {
    const flow = probe({ answer })

    const exitCode = await offerUpdate(rejection, flow.dependencies)

    expect(flow.checks).toEqual(['0.1.170'])
    expect(flow.prompts).toEqual(['Update available: upgrade to v0.1.200 and restart? [Y/n] '])
    expect(flow.installs).toEqual([available])
    expect(flow.restarts).toEqual([installedPath])
    expect(exitCode).toBe(0)
    expect(flow.output()).toContain(rejection.headline)
    expect(flow.output()).toContain('Updated to v0.1.200. Restarting…')
  })

  test("returns the restarted CLI's exit code", async () => {
    const flow = probe({ restart: async () => 7 })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(7)
  })

  test('installs without restarting once the session has done work a restart would repeat', async () => {
    const flow = probe({ canRestart: false })

    const exitCode = await offerUpdate(rejection, flow.dependencies)

    expect(flow.prompts).toEqual(['Update available: upgrade to v0.1.200? [Y/n] '])
    expect(flow.installs).toEqual([available])
    expect(flow.restarts).toEqual([])
    expect(exitCode).toBe(1)
    expect(flow.output()).toContain('Updated to v0.1.200.')
    expect(flow.output()).toContain('run your command again')
    expect(flow.output()).not.toContain('Restarting')
  })

  test.each([
    ['n', 'n'],
    ['no', 'no'],
    ['a closed terminal', null],
  ])('leaves the install alone on %s', async (_case, answer) => {
    const flow = probe({ answer })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.installs).toEqual([])
    expect(flow.output()).toContain('Run `thunderbolt update` when you are ready.')
  })

  const unusable: readonly (readonly [string, UpdateCheck, string])[] = [
    [
      'no release meets the server minimum',
      { kind: 'none-meets-minimum', latest: '0.1.177', minVersion: '9.9.9' },
      'No released Thunderbolt CLI meets v9.9.9 yet (the newest is v0.1.177). Contact your server administrator.\n',
    ],
    [
      'this is already the newest release',
      { kind: 'up-to-date', version: '0.1.150' },
      'v0.1.150 is already the newest release. Contact your server administrator.\n',
    ],
  ]

  test.each(unusable)('neither prompts nor suggests the installer when %s', async (_case, check, explanation) => {
    const flow = probe({ check: async () => check })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.prompts).toEqual([])
    expect(flow.installs).toEqual([])
    expect(flow.output()).toBe(`thunderbolt: ${rejection.headline}\n${explanation}`)
  })

  test('falls back to the installer when GitHub cannot be reached, without prompting', async () => {
    const flow = probe({
      check: async () => {
        throw new Error('could not query GitHub releases (HTTP 403)')
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.prompts).toEqual([])
    expect(flow.output()).toContain(
      `Could not check for updates: could not query GitHub releases (HTTP 403)\nUpdate with: ${installCommand}\n`,
    )
  })

  test('only explains the rejection when nobody can answer, without contacting GitHub', async () => {
    const flow = probe({ interactive: false })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.checks).toEqual([])
    expect(flow.prompts).toEqual([])
    expect(flow.output()).toBe(`thunderbolt: ${rejection.message}\n`)
  })

  test('points a source install at the installer instead of offering an update', async () => {
    const flow = probe({ canSelfUpdate: false })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.checks).toEqual([])
    expect(flow.output()).toBe(`thunderbolt: ${rejection.headline}\nUpdate with: ${installCommand}\n`)
  })

  test('falls back to the installer when the install fails, without restarting', async () => {
    const flow = probe({
      install: async () => {
        throw new Error('checksum mismatch for thunderbolt-cli-linux-x64; nothing was installed')
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.restarts).toEqual([])
    expect(flow.output()).toContain(
      `Update failed: checksum mismatch for thunderbolt-cli-linux-x64; nothing was installed\nUpdate with: ${installCommand}\n`,
    )
  })

  test('says the update landed when only the restart fails, instead of pointing at the installer', async () => {
    const flow = probe({
      restart: async () => {
        throw new Error('spawn ENOEXEC')
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.installs).toEqual([available])
    expect(flow.output()).toEndWith(
      'Updated to v0.1.200, but could not restart: spawn ENOEXEC\nRun your command again.\n',
    )
    expect(flow.output()).not.toContain('Update failed')
  })

  test('stops on Ctrl-C during the download, installing and restarting nothing', async () => {
    const cancellation = new AbortController()
    const flow = probe({
      cancellation: cancellation.signal,
      install: async (_update, signal) => {
        cancellation.abort(new Error('the update was cancelled'))
        throw signal.reason
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(130)
    expect(flow.restarts).toEqual([])
    expect(flow.output()).toEndWith('Update cancelled; nothing was installed.\n')
  })

  test('does not re-run the command when Ctrl-C lands while the new binary is being written', async () => {
    const cancellation = new AbortController()
    const flow = probe({
      cancellation: cancellation.signal,
      install: async () => {
        cancellation.abort(new Error('the update was cancelled'))
        return installedPath
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(130)
    expect(flow.restarts).toEqual([])
    expect(flow.output()).toEndWith('Updated to v0.1.200. Not restarting, since you pressed Ctrl-C.\n')
  })

  test('stops on Ctrl-C while looking for the release, without asking', async () => {
    const cancellation = new AbortController()
    const flow = probe({
      cancellation: cancellation.signal,
      check: async (_minVersion, signal) => {
        cancellation.abort(new Error('the update was cancelled'))
        throw signal.reason
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(130)
    expect(flow.prompts).toEqual([])
    expect(flow.output()).toEndWith('Update cancelled.\n')
  })
})

describe('createOfferUpdate', () => {
  /** A process environment that records the terminal, the install and the restart, in order. */
  const environment = (overrides: Partial<TerminalUpdateEnvironment> = {}) => {
    const events: string[] = []
    const interruptListeners = new Set<() => void>()
    const value: TerminalUpdateEnvironment = {
      isInteractive: () => true,
      openTerminal: () => {
        events.push('open')
        return {
          readLine: async () => '',
          close: () => events.push('close'),
        }
      },
      signalSource: {
        on: (_event, listener) => interruptListeners.add(listener),
        off: (_event, listener) => interruptListeners.delete(listener),
      },
      write: () => {},
      canSelfUpdate: () => true,
      hasSessionProgress: () => false,
      check: async () => available,
      install: async () => {
        events.push('install')
        return installedPath
      },
      restart: async (path, argv) => {
        events.push(`restart ${path} ${argv.join(' ')}`)
        return 0
      },
      ...overrides,
    }
    const pressCtrlC = (): void => {
      for (const listener of interruptListeners) listener()
    }
    return { value, events, pressCtrlC, interruptListeners }
  }

  // An open terminal keeps raw mode, which would swallow the Ctrl-C meant to cancel the download.
  test('releases the terminal as soon as the question is answered, then restarts with the original arguments', async () => {
    const env = environment()

    expect(await createOfferUpdate(['--model', 'x'], env.value)(rejection)).toBe(0)
    expect(env.events).toEqual(['open', 'close', 'install', `restart ${installedPath} --model x`])
    expect(env.interruptListeners.size).toBe(0)
  })

  test('cancels the download on Ctrl-C instead of installing and re-running the command', async () => {
    const env = environment()
    env.value = {
      ...env.value,
      install: async (_update, signal) => {
        env.pressCtrlC()
        throw signal.reason
      },
    }

    expect(await createOfferUpdate([], env.value)(rejection)).toBe(130)
    expect(env.events).toEqual(['open', 'close'])
    expect(env.interruptListeners.size).toBe(0)
  })

  test('never opens the terminal when nobody can answer, so a piped stdin is left unread', async () => {
    const env = environment({ isInteractive: () => false })

    expect(await createOfferUpdate([], env.value)(rejection)).toBe(1)
    expect(env.events).toEqual([])
  })

  test('installs without restarting once the session has made progress', async () => {
    const env = environment({ hasSessionProgress: () => true })

    expect(await createOfferUpdate([], env.value)(rejection)).toBe(1)
    expect(env.events).toEqual(['open', 'close', 'install'])
  })
})

describe('runUpdateCommand', () => {
  test('reports the installed upgrade', async () => {
    const output: string[] = []

    expect(
      await runUpdateCommand(
        (text) => output.push(text),
        async () => updated,
      ),
    ).toBe(0)
    expect(output).toEqual([`Updated thunderbolt v0.1.150 → v0.1.200 (${installedPath}).\n`])
  })

  test('reports an install that is already current', async () => {
    const output: string[] = []
    const update = async (): Promise<UpdateResult> => ({ kind: 'up-to-date', version: '0.1.200' })

    expect(await runUpdateCommand((text) => output.push(text), update)).toBe(0)
    expect(output).toEqual(['thunderbolt v0.1.200 is already the latest release.\n'])
  })

  test('fails with the reason', async () => {
    const output: string[] = []
    const update = async (): Promise<UpdateResult> => {
      throw new Error('no release binary ships for darwin/x64')
    }

    expect(await runUpdateCommand((text) => output.push(text), update)).toBe(1)
    expect(output).toEqual(['thunderbolt update: no release binary ships for darwin/x64\n'])
  })
})
