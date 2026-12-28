/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Save a generated file where the user can find it, as text or bytes.
 *
 * The browser trick — an `<a download>` pointed at a blob URL, clicked
 * programmatically — is the only mechanism available on the web, and it does
 * **not** work in the Tauri webview: there is no download manager behind it, so
 * the click resolves to nothing at all. No error, no file, no console output,
 * which is exactly how the artifact download button came to look broken on
 * desktop while working in every browser.
 *
 * So each platform saves its own way:
 *
 * - **Web**: the anchor trick, into the browser's Downloads.
 * - **Desktop**: `save_to_downloads` in `platform_utils.rs` writes into
 *   Downloads. It creates the file and, while it is still empty, marks it as
 *   downloaded from the internet the way a browser marks its downloads, so Word
 *   opens it in Protected View. Then it writes the bytes. If either step fails,
 *   it deletes the file. `plugin-fs` writes a file in one call, and a call that
 *   fails half way leaves an unmarked file behind, so the webview has no grant
 *   to write into Downloads at all.
 * - **iOS**: `plugin-fs` writes into `BaseDirectory.Document`. Tauri resolves
 *   `Download` to a `~/Downloads` the app sandbox does not have, and the Files
 *   app shows only the app's `Documents` (`UIFileSharingEnabled` in
 *   `Info.plist`). The `$DOCUMENT/*` grants live in
 *   `src-tauri/capabilities/ios-documents.json`, scoped to iOS.
 * - **Android**: `plugin-fs`'s `Download` is the app-private
 *   `getExternalFilesDir`, which the Files app does not show, so `saveToDownloads` in
 *   the Kotlin `PlatformUtilsPlugin` answers the same command as desktop and
 *   inserts into the public Downloads folder through MediaStore. It needs
 *   Android 10 (API 29) and refuses with a message below that.
 *
 * Capabilities, the Rust command and the Kotlin plugin are compiled into the
 * binary, so an app build older than them refuses the save no matter what this
 * file does.
 *
 * Every save that fits in memory goes through here (Mini App downloads and the
 * side view's file previews included). Anything that
 * reimplements the anchor trick for itself is silently web-only, which is the
 * bug above wearing a different filename. Files too large to hold in memory,
 * such as the backup archive, stream through `save-sink.ts` instead.
 */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { invoke } from '@tauri-apps/api/core'
import { BaseDirectory } from '@tauri-apps/api/path'
import { z } from 'zod'
import { uint8ArrayToBase64 } from '@/crypto/primitives'
import { getPlatform, isTauri } from './platform'
import { safeFileNameString } from './safe-file-name'

export type DownloadRequest = {
  /** Filename including extension. Collisions get a numeric suffix. */
  name: string
  /** Text is written as UTF-8, bytes as they are. */
  contents: string | Uint8Array<ArrayBuffer>
  mimeType: string
}

/** `report.html` → `report (1).html`, matching what a browser does. Exported for its own test. */
export const withSuffix = (name: string, attempt: number): string => {
  if (attempt === 0) {
    return name
  }
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? `${name} (${attempt})` : `${name.slice(0, dot)} (${attempt})${name.slice(dot)}`
}

/** The slice of `@tauri-apps/plugin-fs` this needs, so a test can supply it. */
export type DownloadFs = {
  writeTextFile: (path: string, contents: string, options: { baseDir: number; createNew?: boolean }) => Promise<void>
  writeFile: (path: string, data: Uint8Array, options: { baseDir: number; createNew?: boolean }) => Promise<void>
}

/**
 * `save_to_downloads`, answered by `platform_utils.rs` on desktop and `PlatformUtilsPlugin.kt` on Android.
 * `data` is the file's bytes in base64, as IPC args are JSON.
 */
export type SaveToDownloadsArgs = { name: string; mimeType: string; data: string }

/** What a save inside Tauri needs. None of it means anything outside the webview, so tests supply it. */
export type DownloadNative = {
  platform: ReturnType<typeof getPlatform>
  fs: DownloadFs
  /** `invoke` from `@tauri-apps/api/core`, narrowed to what `save_to_downloads` resolves with. */
  invoke: (command: string, args: SaveToDownloadsArgs) => Promise<{ name: string }>
}

/**
 * The Tauri pieces every native save uses, loaded on demand: the platform, `invoke`, and the plugin-fs calls. Both
 * {@link downloadFile} and the streaming saves in `save-sink.ts` take what they need from it.
 */
export const loadTauriNative = async () => {
  const { writeTextFile, writeFile, remove } = await import('@tauri-apps/plugin-fs')
  return { platform: getPlatform(), invoke, fs: { writeTextFile, writeFile, remove } }
}

/**
 * Creates a file in the app's `Documents` on iOS, without overwriting anything already there, and resolves to the
 * name it got. `create` makes the file under one candidate name, refusing an existing one.
 *
 * `createNew` rather than asking `exists()` first: two calls are two moments,
 * and anything that lands in between — a second download of the same artifact,
 * the user saving a file by hand — was overwritten by a check that had already
 * passed. `createNew` makes the filesystem itself refuse, so the only way to
 * clobber a file is for the kernel to say the name was free.
 *
 * Bounded rather than looping until it finds a gap: a directory that somehow
 * has twenty of these does not need a twenty-first, and an unbounded loop over
 * a filesystem call is a hang waiting for an unusual disk.
 *
 * A failure that isn't a collision, such as a missing grant or a full disk,
 * looks identical here, so it costs the remaining attempts and then rethrows *its own* error
 * rather than a synthesized "no unused name". `saveErrorMessage` reads that
 * text, and it is the only thing that distinguishes a missing permission from a
 * crowded folder.
 */
export const createInDocuments = async (
  name: string,
  create: (candidate: string, options: { baseDir: number; createNew: true }) => Promise<void>,
): Promise<string> => {
  let lastError: unknown
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = withSuffix(name, attempt)
    try {
      await create(candidate, { baseDir: BaseDirectory.Document, createNew: true })
      return candidate
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Could not save ${name} to Documents: ${String(lastError)}`)
}

const saveToDocuments = (request: DownloadRequest, fs: DownloadFs): Promise<string> =>
  createInDocuments(request.name, (name, options) =>
    typeof request.contents === 'string'
      ? fs.writeTextFile(name, request.contents, options)
      : fs.writeFile(name, request.contents, options),
  )

/** What `save_to_downloads` rejects with. Tauri's own failures, such as a missing command, carry no `code`. */
const nativeRejection = z.object({ code: z.string().optional(), message: z.string() })

/**
 * A save `save_to_downloads` refused. `code` is the stable reason {@link saveErrorMessage} maps to the user's words;
 * the message is the platform's text, for the console.
 */
export class SaveError extends Error {
  readonly code: string | undefined

  constructor(code: string | undefined, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SaveError'
    this.code = code
  }
}

/**
 * Any failure of a save as a {@link SaveError}. Native rejections are a plain `{ code, message }`, which callers'
 * `String(error)` shows as "[object Object]"; a browser's full-storage error gets the `no_space` code.
 */
export const toSaveError = (error: unknown): SaveError => {
  if (error instanceof SaveError) {
    return error
  }
  if (error instanceof Error) {
    return new SaveError(error.name === 'QuotaExceededError' ? 'no_space' : undefined, error.message, { cause: error })
  }
  const rejection = nativeRejection.safeParse(error)
  return rejection.success
    ? new SaveError(rejection.data.code, rejection.data.message, { cause: error })
    : new SaveError(undefined, String(error), { cause: error })
}

/**
 * Hand the file to `save_to_downloads`. The Rust and the Kotlin side both
 * suffix a taken name themselves, so the name it reports is the one to show. Text goes in as UTF-8
 * bytes, so one command covers both kinds: a `Blob` encodes it exactly as
 * `saveViaBrowser`'s does.
 */
const saveToDownloads = async (request: DownloadRequest, invoke: DownloadNative['invoke']): Promise<string> => {
  const bytes = new Uint8Array(await new Blob([request.contents]).arrayBuffer())
  try {
    const saved = await invoke('plugin:platform-utils|save_to_downloads', {
      name: request.name,
      mimeType: request.mimeType,
      data: uint8ArrayToBase64(bytes),
    })
    return saved.name
  } catch (error) {
    throw toSaveError(error)
  }
}

/**
 * A file the app saved without a browser download bar to show it: a phone's save, or a download from the desktop
 * in-app browser. The notice says where it went.
 */
export type MobileSave = { name: string; platform: 'ios' | 'android' | 'desktop' }

const mobileSaveListeners = new Set<(save: MobileSave) => void>()

/** Call `listener` after each native save on a phone. Returns the unsubscribe. */
export const subscribeToMobileSaves = (listener: (save: MobileSave) => void): (() => void) => {
  mobileSaveListeners.add(listener)
  return () => {
    mobileSaveListeners.delete(listener)
  }
}

/** Tell the listeners from {@link subscribeToMobileSaves} that a phone saved a file. */
export const notifyMobileSave = (save: MobileSave): void => {
  mobileSaveListeners.forEach((listener) => listener(save))
}

const saveNatively = async (request: DownloadRequest, { platform, fs, invoke }: DownloadNative): Promise<string> => {
  const name = await (platform === 'ios' ? saveToDocuments(request, fs) : saveToDownloads(request, invoke))
  if (platform === 'ios' || platform === 'android') {
    notifyMobileSave({ name, platform })
  }
  return name
}

/** Hand a blob to the browser's Downloads through the anchor trick. Web only; returns `name`. */
export const saveBlobViaBrowser = (name: string, blob: Blob): string => {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // Deferred so the browser has time to start reading the blob — revoking
  // synchronously after click() can cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  return name
}

const saveViaBrowser = (request: DownloadRequest): string =>
  saveBlobViaBrowser(request.name, new Blob([request.contents], { type: request.mimeType }))

/**
 * Save a file, resolving to the name it was actually written under.
 *
 * The name is made safe first, the same on every platform: no bidirectional
 * controls that disguise the extension, and none of the characters Windows
 * refuses, such as the `:` in `Meeting 10:30.docx`.
 *
 * Throws on failure rather than reporting it, so the caller decides what the
 * user sees, through {@link saveErrorMessage}. Silence is the one thing this must not do.
 *
 * `native` lets tests run the Tauri branches, which are the ones that had the
 * bugs: `plugin-fs`, the platform and the native command mean nothing outside
 * the webview.
 */
export const downloadFile = async (request: DownloadRequest, native?: DownloadNative): Promise<string> => {
  const safe = { ...request, name: safeFileNameString(request.name) }
  if (native) {
    return saveNatively(safe, native)
  }
  return isTauri() ? saveNatively(safe, await loadTauriNative()) : saveViaBrowser(safe)
}

const namesTaken = msg`Too many files with this name are already in the folder. Rename or move some of them, then try again.`
const noFolder = msg`The folder to save into does not exist.`
const noSpace = msg`There is not enough free space on this device.`

/**
 * The save refusals that get their own words, by stable code: from `save_to_downloads` and the chunked saves (Rust and
 * Kotlin), and `no_space` from {@link toSaveError}.
 */
const saveErrorCodes = new Map<string, MessageDescriptor>([
  ['names_taken', namesTaken],
  [
    'mark_failed',
    msg`The file could not be marked as downloaded from the internet, so it was not saved. The Downloads folder may be on a drive that cannot keep that mark.`,
  ],
  ['no_downloads_folder', noFolder],
  ['needs_android_10', msg`Saving files needs Android 10 or later.`],
  ['no_space', noSpace],
])

/**
 * The OS texts behind errors nobody gave a code: a `write_failed` save, and plugin-fs on iOS. They name internal paths
 * and OS error numbers, so they go to the console and the user gets the reason they stand for.
 */
const osErrorReasons: [RegExp, MessageDescriptor][] = [
  [/os error 17\b|file exists/i, namesTaken],
  [/os error (28|112)\b|no space left|not enough space/i, noSpace],
  [/os error (2|3)\b|no such file|cannot find the path/i, noFolder],
  [
    /os error (1|5|13|30)\b|permission denied|access is denied|forbidden path|read-only/i,
    msg`Thunderbolt is not allowed to save there.`,
  ],
]

/**
 * Why a save from {@link downloadFile} failed, in plain words; resolve it with `i18n._`. Takes the caught error, or
 * its text when something threw a non-`Error`.
 */
export const saveErrorMessage = (error: Error | string): MessageDescriptor => {
  const coded = error instanceof SaveError && error.code ? saveErrorCodes.get(error.code) : undefined
  if (coded) {
    return coded
  }
  if (error instanceof Error && error.name === 'QuotaExceededError') {
    return noSpace
  }
  const message = error instanceof Error ? error.message : error
  return (
    osErrorReasons.find(([pattern]) => pattern.test(message))?.[1] ?? msg`Something went wrong while saving the file.`
  )
}
