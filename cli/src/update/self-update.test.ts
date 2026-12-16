/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkForUpdate,
  checksumFor,
  installUpdate,
  isReleaseBinary,
  pickLatestRelease,
  releaseTarget,
  replaceExecutable,
  updateCli,
  type UpdateFetch,
  type UpdateOptions,
} from './self-update.ts'

const binaryName = 'thunderbolt-cli-linux-x64'
const sha256 = (data: string): string => new Bun.CryptoHasher('sha256').update(data).digest('hex')

/** A GitHub release row as the REST API returns it. */
const release = (tag: string, publishedAt: string, overrides: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: publishedAt,
  assets: [{ name: binaryName }, { name: 'SHA256SUMS' }],
  ...overrides,
})

describe('releaseTarget', () => {
  test.each([
    ['darwin', 'arm64', 'darwin-arm64'],
    ['linux', 'x64', 'linux-x64'],
    ['linux', 'arm64', 'linux-arm64'],
    ['darwin', 'x64', null],
    ['win32', 'x64', null],
  ] as const)('maps %s/%s to %p', (platform, arch, expected) => {
    expect(releaseTarget(platform, arch)).toBe(expected)
  })
})

describe('isReleaseBinary', () => {
  test('accepts only a compiled binary that the release workflow flagged', () => {
    expect(isReleaseBinary('/$bunfs/root/thunderbolt', '1')).toBe(true)
  })

  test.each([
    ['a source checkout, which runs on Bun itself', '/home/me/thunderbolt/cli/src/index.ts', '1'],
    ['a binary compiled locally with `bun run build`', '/$bunfs/root/thunderbolt', ''],
  ])('rejects %s', (_case, main, releaseFlag) => {
    expect(isReleaseBinary(main, releaseFlag)).toBe(false)
  })
})

describe('pickLatestRelease', () => {
  test('picks the most recently published stable release carrying the binary', () => {
    const releases = [
      release('v0.1.180', '2026-12-01T00:00:00Z'),
      release('v0.1.182', '2026-12-05T00:00:00Z'),
      release('v0.1.181', '2026-12-03T00:00:00Z'),
    ]

    expect(pickLatestRelease(releases, binaryName)).toEqual({ tag: 'v0.1.182', version: '0.1.182' })
  })

  test.each([
    ['drafts', { draft: true }],
    ['pre-releases', { prerelease: true }],
    ['non-semver tags', { tag_name: 'nightly' }],
    ['releases still waiting for CLI assets', { assets: [{ name: 'Thunderbolt.dmg' }] }],
    ['releases without checksums', { assets: [{ name: binaryName }] }],
  ])('skips %s', (_case, overrides) => {
    const releases = [
      release('v0.1.180', '2026-12-01T00:00:00Z'),
      release('v0.1.190', '2026-12-09T00:00:00Z', overrides),
    ]

    expect(pickLatestRelease(releases, binaryName)?.tag).toBe('v0.1.180')
  })

  test('returns null for an unexpected payload', () => {
    expect(pickLatestRelease({ message: 'rate limited' }, binaryName)).toBeNull()
  })
})

describe('checksumFor', () => {
  const hash = 'a'.repeat(64)

  test('reads text and binary mode sha256sum lines', () => {
    expect(checksumFor(`${'b'.repeat(64)}  other\n${hash}  ${binaryName}\n`, binaryName)).toBe(hash)
    expect(checksumFor(`${hash.toUpperCase()} *${binaryName}`, binaryName)).toBe(hash)
  })

  test('returns null when the asset is not listed', () => {
    expect(checksumFor(`${hash}  ${binaryName}-old`, binaryName)).toBeNull()
  })
})

describe('updateCli', () => {
  let directory: string
  let executable: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'thunderbolt-update-'))
    executable = join(directory, 'thunderbolt')
    await writeFile(executable, 'old binary', { mode: 0o755 })
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  /** Serves the releases API and one release's assets; anything else is a 404. */
  const githubFetch =
    (assets: { readonly binary: string; readonly manifest: string }, latest = 'v0.1.200'): UpdateFetch =>
    async (url) => {
      if (url.startsWith('https://api.github.com/repos/thunderbird/thunderbolt/releases')) {
        return Response.json([release(latest, '2026-12-05T00:00:00Z')])
      }
      if (url === `https://github.com/thunderbird/thunderbolt/releases/download/${latest}/${binaryName}`) {
        return new Response(assets.binary)
      }
      if (url === `https://github.com/thunderbird/thunderbolt/releases/download/${latest}/SHA256SUMS`) {
        return new Response(assets.manifest)
      }
      return new Response(null, { status: 404 })
    }

  const options = (fetchFn: UpdateFetch, overrides: UpdateOptions = {}): UpdateOptions => ({
    fetchFn,
    currentVersion: '0.1.150',
    executablePath: executable,
    main: '/$bunfs/root/thunderbolt',
    releaseFlag: '1',
    platform: 'linux',
    arch: 'x64',
    ...overrides,
  })

  const verified = { binary: 'new binary', manifest: `${sha256('new binary')}  ${binaryName}\n` }

  test('installs a verified newer release over the executable, leaving no temporary file', async () => {
    const result = await updateCli(options(githubFetch(verified), { minVersion: '0.1.170' }))

    expect(result).toEqual({ kind: 'updated', from: '0.1.150', to: '0.1.200', path: await realpath(executable) })
    expect(await readFile(executable, 'utf8')).toBe('new binary')
    expect((await stat(executable)).mode & 0o777).toBe(0o755)
    expect(await readdir(directory)).toEqual(['thunderbolt'])
  })

  test('refuses a binary whose checksum does not match and keeps the old one', async () => {
    const tampered = { binary: 'tampered', manifest: verified.manifest }

    await expect(updateCli(options(githubFetch(tampered)))).rejects.toThrow('checksum mismatch')
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('refuses a manifest that does not list the binary', async () => {
    const unlisted = { binary: 'new binary', manifest: `${sha256('new binary')}  something-else\n` }

    await expect(updateCli(options(githubFetch(unlisted)))).rejects.toThrow('SHA256SUMS has no checksum')
  })

  test('cancels the binary download when the checksum manifest fails, so nothing keeps the process alive', async () => {
    const serve = githubFetch(verified)
    const binaryCancelled = Promise.withResolvers<void>()
    const manifestMissing: UpdateFetch = async (url, init) => {
      if (url.endsWith('SHA256SUMS')) return new Response(null, { status: 404 })
      if (!url.endsWith(binaryName)) return serve(url, init)
      init?.signal?.addEventListener('abort', () => binaryCancelled.resolve(), { once: true })
      return new Promise<Response>(() => {})
    }

    await expect(updateCli(options(manifestMissing))).rejects.toThrow('HTTP 404')
    await binaryCancelled.promise
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('refuses a newest release older than the server minimum', async () => {
    await expect(updateCli(options(githubFetch(verified), { minVersion: '0.1.300' }))).rejects.toThrow(
      'no release meets v0.1.300 yet; the newest is v0.1.200',
    )
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('checks without downloading: reports the release to offer, or that none meets the minimum', async () => {
    const requests: string[] = []
    const fetchFn: UpdateFetch = async (url) => {
      requests.push(url)
      return githubFetch(verified)(url)
    }

    expect(await checkForUpdate(options(fetchFn, { minVersion: '0.1.170' }))).toEqual({
      kind: 'available',
      from: '0.1.150',
      release: { tag: 'v0.1.200', version: '0.1.200' },
      binaryName,
    })
    expect(await checkForUpdate(options(fetchFn, { minVersion: '9.9.9' }))).toEqual({
      kind: 'none-meets-minimum',
      latest: '0.1.200',
      minVersion: '9.9.9',
    })
    expect(requests).toHaveLength(2)
    expect(requests.every((url) => url.startsWith('https://api.github.com/'))).toBe(true)
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('reports an install that is already current without downloading', async () => {
    const result = await updateCli(options(githubFetch(verified), { currentVersion: '0.1.200' }))

    expect(result).toEqual({ kind: 'up-to-date', version: '0.1.200' })
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('refuses to replace the runtime of a source checkout', async () => {
    await expect(
      updateCli(options(githubFetch(verified), { main: '/home/me/thunderbolt/cli/src/index.ts' })),
    ).rejects.toThrow('built from source')
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('refuses to swap a locally compiled binary for an upstream release', async () => {
    await expect(updateCli(options(githubFetch(verified), { releaseFlag: '' }))).rejects.toThrow(
      'built from source, so it cannot update itself',
    )
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('installs nothing when cancelled during the download', async () => {
    const serve = githubFetch(verified)
    const cancellation = new AbortController()
    const binaryRequested = Promise.withResolvers<void>()
    const hangsOnBinary: UpdateFetch = async (url, init) => {
      if (!url.endsWith(binaryName)) return serve(url, init)
      binaryRequested.resolve()
      return new Promise<Response>(() => {})
    }
    const check = await checkForUpdate(options(hangsOnBinary))
    if (check.kind !== 'available') throw new Error(`expected an available update, got ${check.kind}`)

    const installing = installUpdate(check, options(hangsOnBinary, { signal: cancellation.signal }))
    await binaryRequested.promise
    cancellation.abort(new Error('the update was cancelled'))

    await expect(installing).rejects.toThrow('the update was cancelled')
    expect(await readdir(directory)).toEqual(['thunderbolt'])
    expect(await readFile(executable, 'utf8')).toBe('old binary')
  })

  test('refuses a platform without a release binary', async () => {
    await expect(updateCli(options(githubFetch(verified), { platform: 'darwin', arch: 'x64' }))).rejects.toThrow(
      'no release binary ships for darwin/x64',
    )
  })

  test('surfaces a failed GitHub query', async () => {
    const offline: UpdateFetch = async () => new Response(null, { status: 403 })

    await expect(updateCli(options(offline))).rejects.toThrow('HTTP 403')
  })

  test('compares a pre-release minimum by its numeric core, as the backend gate does', async () => {
    expect(await checkForUpdate(options(githubFetch(verified), { minVersion: '0.2.0-rc.1' }))).toEqual({
      kind: 'none-meets-minimum',
      latest: '0.1.200',
      minVersion: '0.2.0-rc.1',
    })
    expect((await checkForUpdate(options(githubFetch(verified), { minVersion: '0.1.200-rc.1' }))).kind).toBe(
      'available',
    )
  })

  describe('stalled GitHub transfers', () => {
    const stallTimeoutMs = 50

    /** A response body that asks `chunks` for each piece and ends when it returns null. */
    const streamedBody = (chunks: () => Promise<Uint8Array | null>): ReadableStream<Uint8Array> =>
      new ReadableStream({
        pull: async (controller) => {
          const chunk = await chunks()
          if (chunk === null) controller.close()
          else controller.enqueue(chunk)
        },
      })

    test('fails a request that never answers instead of waiting forever', async () => {
      const hung: UpdateFetch = () => new Promise<Response>(() => {})

      await expect(updateCli(options(hung, { stallTimeoutMs }))).rejects.toThrow(
        'the download from api.github.com stopped responding for 0.05s',
      )
    })

    test('fails a binary download that stops mid-transfer and keeps the old binary', async () => {
      const serve = githubFetch(verified)
      const stallsMidBinary: UpdateFetch = async (url, init) => {
        if (!url.endsWith(binaryName)) return serve(url, init)
        let sent = false
        return new Response(
          streamedBody(async () => {
            if (sent) return new Promise<never>(() => {})
            sent = true
            return new TextEncoder().encode('new ')
          }),
        )
      }

      await expect(updateCli(options(stallsMidBinary, { stallTimeoutMs }))).rejects.toThrow(
        'the download from github.com stopped responding',
      )
      expect(await readFile(executable, 'utf8')).toBe('old binary')
    })

    test('lets a slow but steady download finish, even past the stall timeout in total', async () => {
      const serve = githubFetch(verified)
      const slowBinary: UpdateFetch = async (url, init) => {
        if (!url.endsWith(binaryName)) return serve(url, init)
        const pieces = [...'new binary'].map((character) => new TextEncoder().encode(character))
        return new Response(
          streamedBody(async () => {
            await Bun.sleep(stallTimeoutMs / 5)
            return pieces.shift() ?? null
          }),
        )
      }

      const result = await updateCli(options(slowBinary, { stallTimeoutMs }))

      expect(result.kind).toBe('updated')
      expect(await readFile(executable, 'utf8')).toBe('new binary')
    })
  })
})

describe('replaceExecutable', () => {
  test('follows a symlink and replaces its target', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'thunderbolt-update-'))
    try {
      const target = join(directory, 'thunderbolt-real')
      const link = join(directory, 'thunderbolt')
      await writeFile(target, 'old binary', { mode: 0o755 })
      await symlink(target, link)

      await replaceExecutable(new TextEncoder().encode('new binary'), link)

      expect(await readFile(target, 'utf8')).toBe('new binary')
      expect((await stat(link)).isFile()).toBe(true)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
