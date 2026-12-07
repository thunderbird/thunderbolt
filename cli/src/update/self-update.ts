/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * In-place self-update for release binaries. Follows `install.sh`: pick the newest stable GitHub
 * release, download this platform's binary and the release's `SHA256SUMS`, refuse anything whose
 * checksum does not match, then atomically rename the new binary over the running one.
 */

import { randomUUID } from 'node:crypto'
import { chmod, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { compareSemver } from '../../../shared/compare-semver.ts'
import { isRecord } from '../../../shared/lib/is-record.ts'
import { cliVersion } from '../version.ts'

const repository = 'thunderbird/thunderbolt'
const releasesApiUrl = `https://api.github.com/repos/${repository}/releases?per_page=100`
const releasesDownloadUrl = `https://github.com/${repository}/releases/download`
const checksumsAsset = 'SHA256SUMS'
const stableTagPattern = /^v?\d+\.\d+\.\d+$/

/** The installer one-liner, for installs the CLI cannot replace itself. */
export const installCommand = `curl -fsSL https://raw.githubusercontent.com/${repository}/main/install.sh | sh`

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>

export type CliRelease = {
  /** The release tag, e.g. `v0.1.180`. */
  readonly tag: string
  /** The tag without its `v` prefix. */
  readonly version: string
}

export type UpdateResult =
  | { readonly kind: 'up-to-date'; readonly version: string }
  | { readonly kind: 'updated'; readonly from: string; readonly to: string; readonly path: string }

export type UpdateOptions = {
  /** The version the backend requires; the update fails rather than install something older. */
  readonly minVersion?: string | null
  readonly fetchFn?: UpdateFetch
  readonly currentVersion?: string
  readonly executablePath?: string
  readonly main?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
}

/** Maps a platform to its release asset suffix, matching `install.sh`; null where no binary ships. */
export const releaseTarget = (platform: NodeJS.Platform = process.platform, arch: string = process.arch) => {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64'
  return null
}

/**
 * Whether this process is a compiled release binary. `bun build --compile` serves its sources from
 * `/$bunfs/`; from source, `process.execPath` is Bun itself and must never be replaced.
 */
export const isCompiledBinary = (main: string = Bun.main): boolean => main.startsWith('/$bunfs/')

/** Whether this install can replace itself: a compiled binary on a platform with a release asset. */
export const canSelfUpdate = (main: string = Bun.main): boolean => isCompiledBinary(main) && releaseTarget() !== null

/**
 * Picks the newest stable release that already carries `binaryName` and `SHA256SUMS`. CLI assets
 * are uploaded after the release is published, so a just-cut release without them is skipped.
 */
export const pickLatestRelease = (releases: unknown, binaryName: string): CliRelease | null => {
  if (!Array.isArray(releases)) return null
  const candidates = releases.filter(isRecord).flatMap((release) => {
    const { tag_name: tag, draft, prerelease, published_at: publishedAt, assets } = release
    if (typeof tag !== 'string' || !stableTagPattern.test(tag)) return []
    if (draft !== false || prerelease !== false || typeof publishedAt !== 'string' || !Array.isArray(assets)) return []
    const names = new Set(assets.filter(isRecord).map((asset) => asset.name))
    if (!names.has(binaryName) || !names.has(checksumsAsset)) return []
    return [{ tag, version: tag.replace(/^v/, ''), publishedAt }]
  })
  const latest = candidates.toSorted((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0]
  return latest ? { tag: latest.tag, version: latest.version } : null
}

/** Finds the checksum listed for `name` in a `sha256sum` manifest. */
export const checksumFor = (manifest: string, name: string): string | null => {
  for (const line of manifest.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim())
    if (match?.[2] === name) return match[1].toLowerCase()
  }
  return null
}

/** Fetches one URL, failing with a readable message on any non-2xx answer. */
const fetchOk = async (fetchFn: UpdateFetch, url: string, init?: RequestInit): Promise<Response> => {
  const response = await fetchFn(url, init)
  if (!response.ok) throw new Error(`could not download ${url} (HTTP ${response.status})`)
  return response
}

/** Queries GitHub for the newest stable release carrying this platform's binary. */
const fetchLatestRelease = async (fetchFn: UpdateFetch, binaryName: string): Promise<CliRelease> => {
  const response = await fetchOk(fetchFn, releasesApiUrl, {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  })
  const release = pickLatestRelease(await response.json(), binaryName)
  if (release === null) throw new Error(`no stable release with a ${binaryName} binary was found`)
  return release
}

/** Downloads a release binary and returns it only when it matches the release's `SHA256SUMS`. */
const downloadVerifiedBinary = async (
  fetchFn: UpdateFetch,
  release: CliRelease,
  binaryName: string,
): Promise<Uint8Array> => {
  const base = `${releasesDownloadUrl}/${release.tag}`
  const downloadBinary = async (): Promise<Uint8Array> => (await fetchOk(fetchFn, `${base}/${binaryName}`)).bytes()
  const downloadManifest = async (): Promise<string> => (await fetchOk(fetchFn, `${base}/${checksumsAsset}`)).text()
  const [binary, manifest] = await Promise.all([downloadBinary(), downloadManifest()])
  const expected = checksumFor(manifest, binaryName)
  if (expected === null) throw new Error(`${checksumsAsset} has no checksum for ${binaryName}`)
  const actual = new Bun.CryptoHasher('sha256').update(binary).digest('hex')
  if (actual !== expected) throw new Error(`checksum mismatch for ${binaryName}; nothing was installed`)
  return binary
}

/**
 * Atomically replaces the executable at `executablePath` (following symlinks) with `binary`. The
 * temporary file sits beside the target so the rename never crosses a filesystem, and the running
 * process keeps its old inode.
 */
export const replaceExecutable = async (binary: Uint8Array, executablePath: string): Promise<string> => {
  const target = await realpath(executablePath)
  const temporary = join(dirname(target), `.thunderbolt-update-${randomUUID()}`)
  try {
    await writeFile(temporary, binary, { mode: 0o755 })
    await chmod(temporary, 0o755)
    await rename(temporary, target)
    return target
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Updates this release binary to the newest stable release. Refuses source installs and
 * unsupported platforms, and refuses a release older than `minVersion`.
 *
 * @returns whether anything changed, and where the new binary now lives
 */
export const updateCli = async (options: UpdateOptions = {}): Promise<UpdateResult> => {
  const currentVersion = options.currentVersion ?? cliVersion
  if (!isCompiledBinary(options.main)) {
    throw new Error(
      `this thunderbolt is not a release binary, so it cannot update itself. Install one with: ${installCommand}`,
    )
  }
  const target = releaseTarget(options.platform, options.arch)
  if (target === null) {
    throw new Error(
      `no release binary ships for ${options.platform ?? process.platform}/${options.arch ?? process.arch}`,
    )
  }

  const fetchFn = options.fetchFn ?? fetch
  const binaryName = `thunderbolt-cli-${target}`
  const release = await fetchLatestRelease(fetchFn, binaryName)
  if (options.minVersion && compareSemver(release.version, options.minVersion) < 0) {
    throw new Error(
      `the newest release (v${release.version}) is older than the v${options.minVersion} this server needs. Contact your server administrator.`,
    )
  }
  if (compareSemver(release.version, currentVersion) <= 0) return { kind: 'up-to-date', version: currentVersion }

  const binary = await downloadVerifiedBinary(fetchFn, release, binaryName)
  const path = await replaceExecutable(binary, options.executablePath ?? process.execPath)
  return { kind: 'updated', from: currentVersion, to: release.version, path }
}

/**
 * Re-runs the CLI from `executablePath` with the same arguments and terminal, and resolves with its
 * exit code. The child shares the foreground process group, so it receives Ctrl+C itself; the
 * parent only ignores it while waiting.
 */
export const restartCli = async (executablePath: string, argv: readonly string[]): Promise<number> => {
  const ignoreInterrupt = (): void => {}
  process.on('SIGINT', ignoreInterrupt)
  try {
    const child = Bun.spawn([executablePath, ...argv], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' })
    return await child.exited
  } finally {
    process.off('SIGINT', ignoreInterrupt)
  }
}
