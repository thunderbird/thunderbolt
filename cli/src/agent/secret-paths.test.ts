/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { keyStorePath } from '../paths.ts'
import { createKeyFileStore } from '../sync/key-file-store.ts'
import { createHarnessTools } from './harness.ts'
import { attachPermissionGate } from './permissions.ts'
import { guardSecretPaths } from './secret-paths.ts'

describe('secret paths', () => {
  let root: string
  let home: string
  let cwd: string
  let akValue: string

  const run = async (name: string, params: Record<string, unknown>, workspaceRoot?: string) => {
    const tool = createHarnessTools({ cwd, workspaceRoot }, home).find((candidate) => candidate.name === name)!
    const result = await tool.execute('call-1', params as never)
    return (result.content as { text?: string }[]).map((part) => part.text ?? '').join('')
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'tb-secret-paths-')))
    home = join(root, 'home')
    cwd = join(root, 'repo')
    await mkdir(join(home, 'db'), { recursive: true })
    await mkdir(cwd)
    const ak = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
    akValue = (await crypto.subtle.exportKey('jwk', ak)).k!
    await createKeyFileStore(keyStorePath({ THUNDERBOLT_HOME: home })).put([{ id: 'ak', value: ak }], () => {})
    await writeFile(join(home, 'auth.json'), 'auth-secret')
    await writeFile(join(home, 'db', 'powersync.db'), 'db-bytes')
    await writeFile(join(home, 'config.json'), '{"ok":true}')
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  test('regression: read refuses the key file and never returns the account key', async () => {
    const path = keyStorePath({ THUNDERBOLT_HOME: home })
    await expect(run('read', { path })).rejects.toThrow('encryption secrets')
    expect(akValue.length).toBeGreaterThan(0)
  })

  test('the permission gate still lets read through in read-only mode, the tool is what refuses', async () => {
    let gate: ((call: { toolName: string; input: Record<string, unknown> }) => Promise<unknown>) | undefined
    attachPermissionGate(
      { registerToolCallGate: (handler: unknown) => void (gate = handler as typeof gate) } as never,
      {
        getMode: () => 'read-only',
        ask: async () => 'deny',
      },
    )
    const path = join(home, 'auth.json')
    expect(await gate!({ toolName: 'read', input: { path } })).toBeUndefined()
    await expect(run('read', { path })).rejects.toThrow('sign-in')
  })

  test('refuses auth.json, the lock files and everything under db/', async () => {
    for (const name of ['auth.json', 'sync.json', 'e2ee-keys.json.lock', 'e2ee-keys.json.op.lock', 'db/powersync.db']) {
      await expect(run('read', { path: join(home, name) })).rejects.toThrow('secrets')
    }
  })

  test('refuses the temp files a secret write leaves behind', async () => {
    for (const name of ['.e2ee-keys.json.123.0b1f.tmp', '.auth.json.123.0b1f.tmp']) {
      await expect(run('read', { path: join(home, name) })).rejects.toThrow('secrets')
    }
  })

  test('refuses a symlink to the key file and a `..` path', async () => {
    await symlink(join(home, 'e2ee-keys.json'), join(cwd, 'link.json'))
    await expect(run('read', { path: 'link.json' })).rejects.toThrow('secrets')
    await expect(run('read', { path: join(cwd, '..', 'home', 'e2ee-keys.json') })).rejects.toThrow('secrets')
  })

  test('refuses when THUNDERBOLT_HOME is itself a symlink', async () => {
    const linkedHome = join(root, 'linked-home')
    await symlink(home, linkedHome)
    const tool = createHarnessTools({ cwd }, linkedHome).find((candidate) => candidate.name === 'read')!
    await expect(tool.execute('c', { path: join(home, 'e2ee-keys.json') } as never)).rejects.toThrow('secrets')
    await expect(tool.execute('c', { path: join(linkedHome, 'e2ee-keys.json') } as never)).rejects.toThrow('secrets')
  })

  test('refuses write and edit into db/, including a file that does not exist yet', async () => {
    await expect(run('write', { path: join(home, 'db', 'new.db'), content: 'x' })).rejects.toThrow('secrets')
    await expect(
      run('edit', { path: join(home, 'db', 'powersync.db'), edits: [{ oldText: 'db', newText: 'x' }] }),
    ).rejects.toThrow('secrets')
  })

  test('refuses in ACP workspace tools when the workspace contains the home', async () => {
    await expect(run('read', { path: 'home/e2ee-keys.json' }, root)).rejects.toThrow('secrets')
  })

  test('config.json and ordinary files stay reachable', async () => {
    expect(await run('read', { path: join(home, 'config.json') })).toContain('"ok":true')
    await writeFile(join(cwd, 'a.txt'), 'hello')
    expect(await run('read', { path: 'a.txt' })).toContain('hello')
  })

  test('refuses file:// URLs, @file:// and percent-encoded spellings of the secret files', async () => {
    const key = pathToFileURL(keyStorePath({ THUNDERBOLT_HOME: home })).href
    for (const path of [
      key,
      `@${key}`,
      key.replace('e2ee-keys', 'e2ee%2Dkeys'),
      pathToFileURL(join(home, 'auth.json')).href,
    ]) {
      await expect(run('read', { path })).rejects.toThrow('secrets')
    }
    await expect(run('write', { path: key, content: 'x' })).rejects.toThrow('secrets')
    await expect(run('write', { path: `@${key}`, content: 'x' })).rejects.toThrow('secrets')
  })

  test('refuses a no-break-space spelling when the home path contains a space', async () => {
    const spaced = join(root, 'My Stuff')
    await mkdir(join(spaced, 'db'), { recursive: true })
    await writeFile(join(spaced, 'auth.json'), 'auth-secret')
    const tools = createHarnessTools({ cwd }, spaced)
    const read = tools.find((candidate) => candidate.name === 'read')!
    const write = tools.find((candidate) => candidate.name === 'write')!
    const path = join(spaced, 'auth.json').replace(' ', '\u00A0')
    await expect(read.execute('c', { path } as never)).rejects.toThrow('secrets')
    await expect(write.execute('c', { path, content: 'x' } as never)).rejects.toThrow('secrets')
  })

  test('the tool receives the checked absolute path, not the raw argument', async () => {
    await writeFile(join(cwd, 'a.txt'), 'hello')
    const seen: unknown[] = []
    const inner = {
      name: 'read',
      execute: async (_id: string, params: unknown) => (seen.push(params), { content: [] }),
    }
    const [guarded] = guardSecretPaths([inner as never], cwd, home)
    await guarded!.execute('c', { path: `@file://${join(cwd, 'a.txt')}` } as never)
    expect(seen).toEqual([{ path: join(cwd, 'a.txt') }])
  })
})
