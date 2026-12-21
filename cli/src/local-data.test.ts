/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteThunderboltHome } from './local-data.ts'

// Every path here is inside a temp sandbox, and the "user home" is a directory in it, never the real one.
let sandbox: string
let fakeHome: string

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'tb-local-data-'))
  fakeHome = join(sandbox, 'home')
  await mkdir(fakeHome)
  await writeFile(join(fakeHome, 'keep.txt'), 'x')
})

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true })
})

describe('deleteThunderboltHome', () => {
  it('deletes the resolved directory and names it', async () => {
    const dir = join(sandbox, 'thunderbolt')
    await mkdir(dir)
    await writeFile(join(dir, 'auth.json'), '{}')

    const line = await deleteThunderboltHome({ THUNDERBOLT_HOME: dir }, fakeHome)

    expect(existsSync(dir)).toBe(false)
    expect(line).toContain(dir)
    expect(line).toContain('deleted all Thunderbolt data')
  })

  it('deletes the default ~/.thunderbolt under the user home and leaves the rest of it', async () => {
    const dir = join(fakeHome, '.thunderbolt')
    await mkdir(dir)

    await deleteThunderboltHome({}, fakeHome)

    expect(existsSync(dir)).toBe(false)
    expect(existsSync(join(fakeHome, 'keep.txt'))).toBe(true)
  })

  it.each([
    ['the home directory itself', () => fakeHome],
    ['the home directory with a trailing slash', () => `${fakeHome}/`],
    ['an ancestor of the home directory', () => sandbox],
    ['a relative path', () => 'tb-local-data-relative-that-does-not-exist'],
    ['an empty string', () => ''],
  ])('refuses %s and says the data was kept', async (_case, value) => {
    const line = await deleteThunderboltHome({ THUNDERBOLT_HOME: value() }, fakeHome)

    expect(line).toContain('local data was kept')
    expect(line).not.toContain('deleted all')
    expect(existsSync(join(fakeHome, 'keep.txt'))).toBe(true)
  })
})
