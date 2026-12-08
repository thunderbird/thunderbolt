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
import { abortable } from '../lib/abort.ts'
import { cliVersion } from '../version.ts'

const repository = 'thunderbird/thunderbolt'
const releasesApiUrl = `https://api.github.com/repos/${repository}/releases?per_page=100`
const releasesDownloadUrl = `https://github.com/${repository}/releases/download`
const checksumsAsset = 'SHA256SUMS'
const stableTagPattern = /^v?\d+\.\d+\.\d+$/
const defaultStallTimeoutMs = 30_000

/**
 * Baked in as `"1"` by `cli-release.yml` (`--define`), the way the cloud URL is. A binary compiled
 * locally with `bun run build` runs from `/$bunfs/` too, but must not be swapped for an upstream
 * release, so the compiled-filesystem check alone cannot tell the two apart.
 */
const bakedReleaseFlag = process.env.THUNDERBOLT_BUILD_RELEASE

/** The installer one-liner, for installs the CLI cannot replace itself. */
export const installCommand = `curl -fsSL https://raw.githubusercontent.com/${repository}/main/install.sh | sh`

export type UpdateFetch = (url: string, init?: RequestInit) => Promise<Response>

export type CliRelease = {
  /** The release tag, e.g. `v0.1.180`. */
  readonly tag: string
  /** The tag without its `v` prefix. */
  readonly version: string
}

/** A newer release this install can switch to. */
export type AvailableUpdate = {
  readonly kind: 'available'
  readonly from: string
  readonly release: CliRelease
  readonly binaryName: string
}

/** What {@link checkForUpdate} found, before anything is downloaded. */
export type UpdateCheck =
  | { readonly kind: 'up-to-date'; readonly version: string }
  /** No published release is as new as the server requires, so updating cannot help yet. */
  | { readonly kind: 'none-meets-minimum'; readonly latest: string; readonly minVersion: string }
  | AvailableUpdate

export type UpdateResult =
  | { readonly kind: 'up-to-date'; readonly version: string }
  | { readonly kind: 'updated'; readonly from: string; readonly to: string; readonly path: string }

export type UpdateOptions = {
  /** The version the backend requires; a release older than this is never offered. */
  readonly minVersion?: string | null
  readonly fetchFn?: UpdateFetch
  readonly currentVersion?: string
  readonly executablePath?: string
  /** The entry module's path (`Bun.main`), which tells a compiled binary from a source checkout. */
  readonly main?: string
  /** The release flag baked in at build time; see {@link isReleaseBinary}. */
  readonly releaseFlag?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  /** How long a GitHub request may go without receiving any data before it fails. */
  readonly stallTimeoutMs?: number
  /** Cancels the GitHub requests; once the new binary is being written, the install finishes. */
  readonly signal?: AbortSignal
}

const stallTimeout = (options: UpdateOptions): number => options.stallTimeoutMs ?? defaultStallTimeoutMs

/** Maps a platform to its release asset suffix, matching `install.sh`; null where no binary ships. */
export const releaseTarget = (platform: NodeJS.Platform = process.platform, arch: string = process.arch) => {
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64'
  return null
}

/**
 * Whether this process is a binary published by `cli-release.yml`. It must be compiled: `bun build
 * --compile` serves its sources from `/$bunfs/`, while from source `process.execPath` is Bun itself
 * and must never be replaced. And it must carry the release flag, so a local build is never swapped
 * for an upstream release.
 */
export const isReleaseBinary = (main: string = Bun.main, releaseFlag: string | undefined = bakedReleaseFlag): boolean =>
  main.startsWith('/$bunfs/') && releaseFlag === '1'

/** Whether this install can replace itself: a release binary on a platform with a release asset. */
export const canSelfUpdate = (): boolean => isReleaseBinary() && releaseTarget() !== null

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

/**
 * Downloads one URL in full, failing with a readable message on a non-2xx answer or when nothing
 * arrives for `stallMs`. The timer restarts on every chunk, so it covers a hung request and a body
 * that stops mid-transfer without capping a slow but steady download of the ~100 MB binary. The
 * request is aborted once it settles, so an unread error body or a cancelled sibling download never
 * keeps the process alive.
 */
const download = async (
  fetchFn: UpdateFetch,
  url: string,
  stallMs: number,
  init: RequestInit = {},
): Promise<Uint8Array> => {
  const controller = new AbortController()
  const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
  const stalled = new Error(`the download from ${new URL(url).host} stopped responding for ${stallMs / 1_000}s`)
  const timer = setTimeout(() => controller.abort(stalled), stallMs)
  try {
    const response = await abortable(fetchFn(url, { ...init, signal }), signal)
    if (!response.ok) throw new Error(`could not download ${url} (HTTP ${response.status})`)
    if (response.body === null) return new Uint8Array()
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    while (true) {
      // Raced against the abort as well, so a body that ignores its signal still times out.
      const { done, value } = await abortable(reader.read(), signal)
      if (done) return Buffer.concat(chunks)
      chunks.push(value)
      timer.refresh()
    }
  } catch (error) {
    throw controller.signal.aborted ? stalled : error
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** Queries GitHub for the newest stable release carrying this platform's binary. */
const fetchLatestRelease = async (
  fetchFn: UpdateFetch,
  binaryName: string,
  stallMs: number,
  signal?: AbortSignal,
): Promise<CliRelease> => {
  const body = await download(fetchFn, releasesApiUrl, stallMs, {
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
    signal,
  })
  const release = pickLatestRelease(JSON.parse(new TextDecoder().decode(body)), binaryName)
  if (release === null) throw new Error(`no stable release with a ${binaryName} binary was found`)
  return release
}

/** Downloads a release binary and returns it only when it matches the release's `SHA256SUMS`. */
const downloadVerifiedBinary = async (
  fetchFn: UpdateFetch,
  release: CliRelease,
  binaryName: string,
  stallMs: number,
  cancellation?: AbortSignal,
): Promise<Uint8Array> => {
  const base = `${releasesDownloadUrl}/${release.tag}`
  // When either download fails, cancel the other rather than finish a binary nobody will install.
  const sibling = new AbortController()
  const signal = cancellation ? AbortSignal.any([sibling.signal, cancellation]) : sibling.signal
  try {
    const [binary, manifest] = await Promise.all([
      download(fetchFn, `${base}/${binaryName}`, stallMs, { signal }),
      download(fetchFn, `${base}/${checksumsAsset}`, stallMs, { signal }),
    ])
    const expected = checksumFor(new TextDecoder().decode(manifest), binaryName)
    if (expected === null) throw new Error(`${checksumsAsset} has no checksum for ${binaryName}`)
    const actual = new Bun.CryptoHasher('sha256').update(binary).digest('hex')
    if (actual !== expected) throw new Error(`checksum mismatch for ${binaryName}; nothing was installed`)
    return binary
  } finally {
    sibling.abort()
  }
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
 * Finds the release this install would update to, without downloading it. Refuses source installs
 * and unsupported platforms, and reports when no release meets `minVersion` yet.
 */
export const checkForUpdate = async (options: UpdateOptions = {}): Promise<UpdateCheck> => {
  const currentVersion = options.currentVersion ?? cliVersion
  if (!isReleaseBinary(options.main, options.releaseFlag)) {
    throw new Error(
      `this thunderbolt was built from source, so it cannot update itself. Pull and rebuild it, or install a release with: ${installCommand}`,
    )
  }
  const target = releaseTarget(options.platform, options.arch)
  if (target === null) {
    throw new Error(
      `no release binary ships for ${options.platform ?? process.platform}/${options.arch ?? process.arch}`,
    )
  }

  const binaryName = `thunderbolt-cli-${target}`
  const release = await fetchLatestRelease(options.fetchFn ?? fetch, binaryName, stallTimeout(options), options.signal)
  if (options.minVersion && compareSemver(release.version, options.minVersion) < 0) {
    return { kind: 'none-meets-minimum', latest: release.version, minVersion: options.minVersion }
  }
  if (compareSemver(release.version, currentVersion) <= 0) return { kind: 'up-to-date', version: currentVersion }
  return { kind: 'available', from: currentVersion, release, binaryName }
}

/**
 * Downloads, verifies and installs a release found by {@link checkForUpdate}.
 *
 * @returns where the new binary now lives
 */
export const installUpdate = async (update: AvailableUpdate, options: UpdateOptions = {}): Promise<string> => {
  const binary = await downloadVerifiedBinary(
    options.fetchFn ?? fetch,
    update.release,
    update.binaryName,
    stallTimeout(options),
    options.signal,
  )
  options.signal?.throwIfAborted()
  return replaceExecutable(binary, options.executablePath ?? process.execPath)
}

/**
 * Updates this release binary to the newest stable release, for `thunderbolt update`.
 *
 * @returns whether anything changed, and where the new binary now lives
 */
export const updateCli = async (options: UpdateOptions = {}): Promise<UpdateResult> => {
  const check = await checkForUpdate(options)
  if (check.kind === 'none-meets-minimum') {
    throw new Error(`no release meets v${check.minVersion} yet; the newest is v${check.latest}`)
  }
  if (check.kind === 'up-to-date') return check
  const path = await installUpdate(check, options)
  return { kind: 'updated', from: check.from, to: check.release.version, path }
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
