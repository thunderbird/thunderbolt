/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { extractNativeAssets, loadNativeAssets, type NativeAssets } from './native-assets.ts'

const bytes = (text: string) => new TextEncoder().encode(text)
const assets = (sqlite: string): NativeAssets => ({
  extension: { name: 'libpowersync_test.so', bytes: bytes('extension') },
  sqlite: { name: 'libsqlite3.dylib', bytes: bytes(sqlite) },
})

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'thunderbolt-assets-'))
})
afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

const modeOf = async (path: string) => (await stat(path)).mode & 0o777

describe('extractNativeAssets', () => {
  it('keys the folder by content hash with private modes', async () => {
    const { extensionPath, sqliteLib } = await extractNativeAssets(home, assets('one'))

    const dir = dirname(extensionPath)
    expect(dir).toMatch(/lib\/[^/]+-[0-9a-f]{12}$/)
    expect(await modeOf(dir)).toBe(0o700)
    expect(await modeOf(extensionPath)).toBe(0o500)
    expect(await modeOf(sqliteLib as string)).toBe(0o500)
    expect(await Bun.file(extensionPath).text()).toBe('extension')
  })

  it('is a no-op when the bytes are already extracted', async () => {
    const first = await extractNativeAssets(home, assets('one'))
    const before = (await stat(first.extensionPath)).ino

    const second = await extractNativeAssets(home, assets('one'))

    expect(second).toEqual(first)
    expect((await stat(second.extensionPath)).ino).toBe(before)
  })

  it('re-extracts a file that was left short by a crash', async () => {
    const first = await extractNativeAssets(home, assets('one'))
    await rm(first.extensionPath)
    await writeFile(first.extensionPath, 'sh')

    const second = await extractNativeAssets(home, assets('one'))

    expect(second).toEqual(first)
    expect(await Bun.file(second.extensionPath).text()).toBe('extension')
  })

  it('uses a new folder when a library changes', async () => {
    const first = await extractNativeAssets(home, assets('one'))
    const second = await extractNativeAssets(home, assets('two'))

    expect(second.sqliteLib).not.toBe(first.sqliteLib)
    expect(await readdir(join(home, 'lib'))).toHaveLength(2)
  })
})

describe('loadNativeAssets', () => {
  it('points at the build script when the vendored libsqlite3 is missing on macOS', async () => {
    const darwin = loadNativeAssets({
      embedded: [],
      powersyncDir: new URL('../../node_modules/@powersync/node/lib/', import.meta.url),
      vendorDir: new URL(`file://${home}/`),
      platform: 'darwin',
      arch: 'arm64',
    })

    await expect(darwin).rejects.toThrow('cli/scripts/build-sqlite.sh')
  })
})
