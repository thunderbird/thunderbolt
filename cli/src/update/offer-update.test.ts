/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, test } from 'bun:test'
import { offerUpdate, runUpdateCommand, type OfferUpdateDependencies } from './offer-update.ts'
import { installCommand, type UpdateOptions, type UpdateResult } from './self-update.ts'
import { AppVersionUnsupportedError } from './version-gate.ts'

const rejection = new AppVersionUnsupportedError('0.1.170')
const updated: UpdateResult = {
  kind: 'updated',
  from: '0.1.150',
  to: '0.1.200',
  path: '/home/me/.local/bin/thunderbolt',
}

/** Records every side effect of one prompt flow. */
const probe = (overrides: Partial<OfferUpdateDependencies> & { readonly answer?: string | null } = {}) => {
  const output: string[] = []
  const prompts: string[] = []
  const updates: UpdateOptions[] = []
  const restarts: string[] = []
  const dependencies: OfferUpdateDependencies = {
    interactive: true,
    canSelfUpdate: true,
    readLine: async (prompt) => {
      prompts.push(prompt)
      return overrides.answer === undefined ? '' : overrides.answer
    },
    write: (text) => output.push(text),
    update: async (options) => {
      updates.push(options)
      return updated
    },
    restart: async (path) => {
      restarts.push(path)
      return 0
    },
    ...overrides,
  }
  return { dependencies, output: () => output.join(''), prompts, updates, restarts }
}

describe('offerUpdate', () => {
  test.each([
    ['an empty answer', ''],
    ['y', 'y'],
    ['YES', 'YES'],
  ])('updates to at least the server minimum and restarts on %s', async (_case, answer) => {
    const flow = probe({ answer })

    const exitCode = await offerUpdate(rejection, flow.dependencies)

    expect(flow.prompts).toEqual(['Update available: upgrade to the latest version and restart? [Y/n] '])
    expect(flow.updates).toEqual([{ minVersion: '0.1.170' }])
    expect(flow.restarts).toEqual([updated.path])
    expect(exitCode).toBe(0)
    expect(flow.output()).toContain(rejection.headline)
    expect(flow.output()).toContain('Updated to v0.1.200. Restarting…')
  })

  test("returns the restarted CLI's exit code", async () => {
    const flow = probe({ restart: async () => 7 })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(7)
  })

  test.each([
    ['n', 'n'],
    ['no', 'no'],
    ['a closed terminal', null],
  ])('leaves the install alone on %s', async (_case, answer) => {
    const flow = probe({ answer })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.updates).toEqual([])
    expect(flow.output()).toContain('Run `thunderbolt update` when you are ready.')
  })

  test('only explains the rejection when nobody can answer', async () => {
    const flow = probe({ interactive: false })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.prompts).toEqual([])
    expect(flow.output()).toBe(`thunderbolt: ${rejection.message}\n`)
  })

  test('points a source install at the installer instead of offering an update', async () => {
    const flow = probe({ canSelfUpdate: false })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.prompts).toEqual([])
    expect(flow.output()).toBe(`thunderbolt: ${rejection.headline}\nUpdate with: ${installCommand}\n`)
  })

  test('falls back to the installer when the update fails, without restarting', async () => {
    const flow = probe({
      update: async () => {
        throw new Error('checksum mismatch for thunderbolt-cli-linux-x64; nothing was installed')
      },
    })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.restarts).toEqual([])
    expect(flow.output()).toContain(
      `Update failed: checksum mismatch for thunderbolt-cli-linux-x64; nothing was installed\nUpdate with: ${installCommand}\n`,
    )
  })

  test('does not restart when no newer release exists', async () => {
    const flow = probe({ update: async () => ({ kind: 'up-to-date', version: '0.1.150' }) })

    expect(await offerUpdate(rejection, flow.dependencies)).toBe(1)
    expect(flow.restarts).toEqual([])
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
    expect(output).toEqual([`Updated thunderbolt v0.1.150 → v0.1.200 (${updated.path}).\n`])
  })

  test('reports an install that is already current', async () => {
    const output: string[] = []

    expect(
      await runUpdateCommand(
        (text) => output.push(text),
        async () => ({ kind: 'up-to-date', version: '0.1.200' }),
      ),
    ).toBe(0)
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
