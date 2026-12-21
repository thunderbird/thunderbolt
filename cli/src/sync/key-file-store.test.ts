/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateAK, generateKeyPair, generateMlKemKeyPair } from '../../../shared/sync/crypto/primitives'
import { keyStorePath } from '../paths.ts'
import { createDeviceKeys } from './device-keys.ts'
import { createKeyFileLocks, createKeyFileStore } from './key-file-store.ts'

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tb-keys-'))
  path = join(dir, 'home', 'e2ee-keys.json')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const noop = () => {}
const modeOf = async (target: string): Promise<number> => (await stat(target)).mode & 0o777

describe('keyStorePath', () => {
  it('lives under THUNDERBOLT_HOME', () => {
    expect(keyStorePath({ THUNDERBOLT_HOME: '/x' })).toBe('/x/e2ee-keys.json')
  })
})

describe('key file store', () => {
  it('round-trips every value type and reads non-private keys back correctly', async () => {
    const store = createKeyFileStore(path)
    const pair = await generateKeyPair(true)
    const ak = await generateAK(true)
    const anchor = { version: 1, iv: 'aXY=', ciphertext: 'Y3Q=' }
    const encrypted = { iv: new Uint8Array([1, 2, 3]), ciphertext: new Uint8Array([4, 5, 6]) }
    await store.put(
      [
        { id: 'priv', value: pair.privateKey },
        { id: 'pub', value: pair.publicKey },
        { id: 'ak', value: ak },
        { id: 'bytes', value: new Uint8Array([9, 8, 7]) },
        { id: 'enc', value: encrypted },
        { id: 'anchor', value: anchor },
        { id: 'str', value: 'hello' },
      ],
      noop,
    )

    const [priv, pub, akOut, bytes, enc, anchorOut, str, missing] = await store.get([
      'priv',
      'pub',
      'ak',
      'bytes',
      'enc',
      'anchor',
      'str',
      'nope',
    ])
    expect((priv as CryptoKey).extractable).toBe(false)
    expect((priv as CryptoKey).usages).toEqual(['deriveBits'])
    expect((pub as CryptoKey).extractable).toBe(true)
    expect((akOut as CryptoKey).extractable).toBe(false)
    expect((akOut as CryptoKey).usages.sort()).toEqual(['unwrapKey', 'wrapKey'])
    expect(bytes).toEqual(new Uint8Array([9, 8, 7]))
    expect(enc).toEqual(encrypted)
    expect(anchorOut).toEqual(anchor)
    expect(str).toBe('hello')
    expect(missing).toBeNull()
  })

  it('round-trips the ML-KEM secret through key storage', async () => {
    const { keys } = createDeviceKeys(path)
    const { privateKey, publicKey } = await generateKeyPair(true)
    const mlkem = generateMlKemKeyPair()
    await keys.storeKeyPair(privateKey, publicKey, mlkem.publicKey, mlkem.secretKey)

    const stored = await keys.getKeyPair()
    expect(stored?.mlkemSecretKey).toEqual(mlkem.secretKey)
    expect(stored?.ecdhPrivateKey.extractable).toBe(false)
  })

  it('writes the file at 0600 in a 0700 directory', async () => {
    await createKeyFileStore(path).put([{ id: 'a', value: 'x' }], noop)
    expect(await modeOf(path)).toBe(0o600)
    expect(await modeOf(join(dir, 'home'))).toBe(0o700)
  })

  it('lists only the entries under a prefix', async () => {
    const store = createKeyFileStore(path)
    await store.put(
      [
        { id: 'dek_0', value: 'a' },
        { id: 'dek_1', value: 'b' },
        { id: 'other', value: 'c' },
      ],
      noop,
    )
    const listed = await store.list('dek_')
    expect(listed.map((entry) => entry.id).sort()).toEqual(['dek_0', 'dek_1'])
  })

  it('keeps both of two concurrent puts', async () => {
    const store = createKeyFileStore(path)
    await Promise.all([store.put([{ id: 'a', value: '1' }], noop), store.put([{ id: 'b', value: '2' }], noop)])
    expect(await store.get(['a', 'b'])).toEqual(['1', '2'])
  })

  it('skips the write when assertCurrent throws on put and delete', async () => {
    const store = createKeyFileStore(path)
    await store.put([{ id: 'a', value: '1' }], noop)
    const stale = () => {
      throw new Error('stale')
    }

    await expect(
      store.put(
        [
          { id: 'a', value: '2' },
          { id: 'b', value: '3' },
        ],
        stale,
      ),
    ).rejects.toThrow('stale')
    await expect(store.delete(['a'], stale)).rejects.toThrow('stale')
    expect(await store.get(['a', 'b'])).toEqual(['1', null])
  })

  it('deletes entries', async () => {
    const store = createKeyFileStore(path)
    await store.put(
      [
        { id: 'a', value: '1' },
        { id: 'b', value: '2' },
      ],
      noop,
    )
    await store.delete(['a'], noop)
    expect(await store.get(['a', 'b'])).toEqual([null, '2'])
  })

  it('leaves the old file readable when a write was interrupted', async () => {
    const store = createKeyFileStore(path)
    await store.put([{ id: 'a', value: '1' }], noop)
    await writeFile(join(dir, 'home', '.e2ee-keys.json.1.dead.tmp'), '{"version":1,"entr')
    expect(await store.get(['a'])).toEqual(['1'])
  })

  it('reports a corrupt file without quoting it', async () => {
    await mkdir(join(dir, 'home'), { recursive: true })
    await writeFile(path, '{"version":1,"entries":{"k":{"kty":"EC","d":"secret-material')

    const failure = await createKeyFileStore(path)
      .get(['k'])
      .catch((error: Error) => error)

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain('unreadable')
    expect((failure as Error).message).not.toContain('secret')
  })

  it('refuses to store a non-extractable private key', async () => {
    const { privateKey } = await generateKeyPair(false)
    await expect(createKeyFileStore(path).put([{ id: 'k', value: privateKey }], noop)).rejects.toMatchObject({
      name: 'InvalidAccessError',
    })
  })

  it('clear empties the store and clearAllKeys leaves no file or lock', async () => {
    const { keys, forgetDeviceKeys } = createDeviceKeys(path)
    await keys.storePrimaryKeyId('0')
    await forgetDeviceKeys()

    expect(await createKeyFileStore(path).get(['thunderbolt_primary_key_id'])).toEqual([null])
    expect(await readdir(join(dir, 'home'))).toEqual([])
  })

  it('serialises the key-store lock and reports it supported', async () => {
    const locks = createKeyFileLocks(path)
    expect(locks.supported()).toBe(true)
    const order: string[] = []
    await Promise.all([
      locks.request(async () => {
        order.push('a-in')
        await new Promise((resolve) => setTimeout(resolve, 30))
        order.push('a-out')
      }),
      locks.request(async () => {
        order.push('b-in')
        order.push('b-out')
      }),
    ])
    expect(order.join(',')).toMatch(/^(a-in,a-out,b-in,b-out|b-in,b-out,a-in,a-out)$/)
  })

  it('keeps every write from two processes contending for the file', async () => {
    const script = `
      import { createKeyFileStore } from ${JSON.stringify(join(import.meta.dir, 'key-file-store.ts'))}
      const store = createKeyFileStore(${JSON.stringify(path)})
      for (let i = 0; i < 8; i++) await store.put([{ id: process.env.PREFIX + i, value: 'v' }], () => {})
    `
    const run = (prefix: string) =>
      Bun.spawn([process.execPath, '-e', script], {
        env: { ...process.env, PREFIX: prefix },
        stdout: 'inherit',
        stderr: 'inherit',
      })
    const children = [run('p'), run('q')]
    const codes = await Promise.all(children.map((child) => child.exited))
    expect(codes).toEqual([0, 0])

    const listed = await createKeyFileStore(path).list('')
    expect(listed).toHaveLength(16)
  })
})
