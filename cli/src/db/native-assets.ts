/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * The native libraries the local database needs: the PowerSync core extension and, on macOS, a libsqlite3 that allows
 * extension loading. A compiled binary carries its own target's libraries as extra build entrypoints; dlopen needs
 * real files, so they are extracted into a folder named by their content hash.
 */

import { createHash } from 'node:crypto'
import { chmod, lstat, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureSecureDir, writeSecureBytes } from '../lib/secure-fs.ts'
import { nativeLibDir } from '../paths.ts'
import { cliVersion } from '../version.ts'

const libraryMode = 0o500
const sqliteFileName = 'libsqlite3.dylib'

type NamedBytes = { readonly name: string; readonly bytes: Uint8Array }

/** Where the libraries come from: the compiled binary's embedded files, else the host's checkout. */
export type NativeAssetSources = {
  readonly embedded: readonly Blob[]
  readonly powersyncDir: URL
  readonly vendorDir: URL
  readonly platform: NodeJS.Platform
  readonly arch: string
}

/** Resolved library bytes, with their on-disk file names. */
export type NativeAssets = {
  readonly extension: NamedBytes
  readonly sqlite: NamedBytes | null
}

/** Extracted library paths; `sqliteLib` is null where the runtime's own SQLite is used. */
export type NativeLibraryPaths = { readonly extensionPath: string; readonly sqliteLib: string | null }

const defaultSources = (): NativeAssetSources => ({
  embedded: Bun.embeddedFiles,
  powersyncDir: new URL('../../node_modules/@powersync/node/lib/', import.meta.url),
  vendorDir: new URL('../../vendor/', import.meta.url),
  platform: process.platform,
  arch: process.arch,
})

/** The PowerSync core library file name for a platform and architecture. */
const extensionFileName = (platform: NodeJS.Platform, arch: string): string => {
  const cpu = arch === 'arm64' ? 'aarch64' : arch
  if (platform === 'darwin') return `libpowersync_${cpu}.macos.dylib`
  if (platform === 'linux') return `libpowersync_${cpu}.linux.so`
  throw new Error(`the local database is not supported on ${platform}/${arch}`)
}

/** Reads a library from the embedded files by base name (Bun may append a content hash), else from disk. */
const readLibrary = async (
  fileName: string,
  embedded: readonly Blob[],
  dir: URL,
  hint?: string,
): Promise<NamedBytes> => {
  const dot = fileName.lastIndexOf('.')
  const stem = fileName.slice(0, dot)
  const suffix = fileName.slice(dot)
  const blob = embedded.find((file) => {
    const name = (file as Blob & { name?: string }).name ?? ''
    return name.startsWith(stem) && name.endsWith(suffix)
  })
  if (blob) return { name: fileName, bytes: new Uint8Array(await blob.arrayBuffer()) }
  if (embedded.length > 0) throw new Error(`${fileName} is not embedded in this binary`)
  const url = new URL(fileName, dir)
  const file = Bun.file(url)
  if (!(await file.exists())) throw new Error(`${fileName} not found at ${url.pathname}${hint ? `; ${hint}` : ''}`)
  return { name: fileName, bytes: new Uint8Array(await file.arrayBuffer()) }
}

/** Loads the libraries this host needs. On macOS the vendored libsqlite3 is required (see cli/scripts/build-sqlite.sh). */
export const loadNativeAssets = async (sources: NativeAssetSources = defaultSources()): Promise<NativeAssets> => {
  const { embedded, powersyncDir, vendorDir, platform, arch } = sources
  const extension = await readLibrary(extensionFileName(platform, arch), embedded, powersyncDir)
  if (platform !== 'darwin') return { extension, sqlite: null }
  const sqlite = await readLibrary(sqliteFileName, embedded, vendorDir, 'run cli/scripts/build-sqlite.sh')
  return { extension, sqlite }
}

const hashAssets = (assets: NativeAssets): string => {
  const hash = createHash('sha256')
  for (const file of [assets.extension, assets.sqlite]) {
    if (file) hash.update(file.name).update(file.bytes)
  }
  return hash.digest('hex').slice(0, 12)
}

/** The size of an extracted file, or `null` when it is not there. */
const sizeOrNull = async (path: string): Promise<number | null> => {
  try {
    return (await lstat(path)).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Writes one library via a temp name and rename, so concurrent starts never see a partial file. */
const extractLibrary = async (dir: string, file: NamedBytes): Promise<string> => {
  const target = join(dir, file.name)
  // A short file left by a crash mid-write is replaced, never loaded.
  if ((await sizeOrNull(target)) === file.bytes.length) return target
  const temp = `${target}.${process.pid}.tmp`
  try {
    await writeSecureBytes(temp, file.bytes, libraryMode)
    await rename(temp, target)
  } finally {
    await rm(temp, { force: true })
  }
  await chmod(target, libraryMode)
  return target
}

/**
 * Extracts the libraries to `<home>/lib/<cliVersion>-<sha256[:12]>/` (dir 0700, files 0500). The path is the content
 * hash, so a changed library lands in a fresh folder; a file of the wrong size inside it is rewritten.
 */
export const extractNativeAssets = async (home: string, assets?: NativeAssets): Promise<NativeLibraryPaths> => {
  const resolved = assets ?? (await loadNativeAssets())
  const dir = join(nativeLibDir(home), `${cliVersion}-${hashAssets(resolved)}`)
  await ensureSecureDir(dir)
  const extensionPath = await extractLibrary(dir, resolved.extension)
  const sqliteLib = resolved.sqlite ? await extractLibrary(dir, resolved.sqlite) : null
  return { extensionPath, sqliteLib }
}
