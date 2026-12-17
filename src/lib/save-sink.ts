/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Streaming saves, for files too large to hold in memory (the backup archive). `download.ts` saves files that fit.
 *
 * On the web, in this order:
 * - **Picker** (Chromium desktop): `showSaveFilePicker`, then the file's own writable. Chromium writes to a `.crswap`
 *   and commits only on close, so an abort leaves nothing.
 * - **OPFS staging** (Safari, Firefox, Android Chrome): a worker writes `exports/<uuid>.zip` in the origin private
 *   file system, then the finished file goes to the browser's Downloads. The staged copy stays until the next export,
 *   import or app start clears it.
 * - **Memory** (no staging, as in private windows): the chunks collect into a `Blob`.
 *
 * In the Tauri apps, chunked into native calls:
 * - **Desktop:** `begin_save` / `append_save` / `finish_save` / `abort_save` in `platform_utils.rs`, which write into
 *   Downloads and set the downloaded-from-the-internet mark on the empty file. Chunks go as raw IPC bytes.
 * - **Android:** the same commands in the Kotlin `PlatformUtilsPlugin`, through a pending MediaStore item. Chunks go as
 *   base64, because Android IPC is JSON.
 * - **iOS:** plugin-fs appends to a file it created in `Documents`.
 */

import { usesCloudStorage } from '@/db/powersync/sync-state'
import { BaseDirectory } from '@tauri-apps/api/path'
import { uint8ArrayToBase64 } from '@/crypto/primitives'
import { createInDocuments, loadTauriNative, notifyMobileSave, saveBlobViaBrowser, toSaveError } from './download'
import { isTauri, type getPlatform } from './platform'
import { safeFileNameString } from './safe-file-name'

export type SaveSink = {
  writable: WritableStream<Uint8Array>
  /** Whether the file is built in memory (no picker or staging), which a very large export may not fit. */
  isInMemory: boolean
  /** Resolves to the name the file was saved under. */
  finish: () => Promise<string>
  /** Discards the partial file. Safe to call twice. */
  abort: () => Promise<void>
}

/** What one kind of sink does; {@link toSaveSink} adds the error mapping and the idempotent abort. */
type SinkTarget = {
  write: (chunk: Uint8Array) => Promise<void>
  finish: () => Promise<string>
  abort: () => Promise<void>
}

/** A message to `opfs-stage.worker.ts`. Each is answered by a {@link StageReply} with the same id. */
export type StageRequest =
  | { id: number; type: 'open'; path: readonly string[] }
  | { id: number; type: 'write'; bytes: Uint8Array }
  | { id: number; type: 'close' }
  | { id: number; type: 'abort' }

export type StageReply = { id: number; ok: true } | { id: number; ok: false; name: string; message: string }

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

type PickerOptions = { suggestedName: string; types: Array<{ accept: Record<string, string[]> }> }

type PickerHandle = { name: string; createWritable: () => Promise<WritableStream<Uint8Array>> }

type PickerWindow = Window & { showSaveFilePicker?: (options: PickerOptions) => Promise<PickerHandle> }

/** `invoke` from `@tauri-apps/api/core`, as the native sinks call it. */
type NativeInvoke = (
  command: string,
  args?: Record<string, unknown> | Uint8Array,
  options?: { headers: Record<string, string> },
) => Promise<unknown>

/** The slice of `@tauri-apps/plugin-fs` the iOS sink uses. */
export type NativeSaveFs = {
  writeFile: (
    path: string,
    data: Uint8Array,
    options: { baseDir: number; append?: boolean; create?: boolean; createNew?: boolean },
  ) => Promise<void>
  remove: (path: string, options: { baseDir: number }) => Promise<void>
}

/** What a save inside Tauri needs (see `loadTauriNative`). None of it means anything outside the webview. */
export type NativeSaveDeps = {
  platform: ReturnType<typeof getPlatform>
  invoke: NativeInvoke
  fs: NativeSaveFs
}

/** The platform pieces a sink uses, so tests can supply them. */
export type SaveSinkDeps = {
  isTauri: () => boolean
  loadNative: () => Promise<NativeSaveDeps>
  showSaveFilePicker: PickerWindow['showSaveFilePicker']
  getDirectory: (() => Promise<FileSystemDirectoryHandle>) | undefined
  createStageWorker: () => Worker
  saveBlob: (name: string, blob: Blob) => string
}

const defaultDeps = (): SaveSinkDeps => {
  const picker = (window as PickerWindow).showSaveFilePicker
  const storage = typeof navigator === 'undefined' ? undefined : navigator.storage
  return {
    isTauri,
    loadNative: loadTauriNative,
    showSaveFilePicker: picker?.bind(window),
    getDirectory: !usesCloudStorage() && storage?.getDirectory ? () => storage.getDirectory() : undefined,
    createStageWorker: () => new Worker(new URL('./opfs-stage.worker.ts', import.meta.url), { type: 'module' }),
    saveBlob: saveBlobViaBrowser,
  }
}

const stagingDirectoryName = 'exports'

/**
 * How long a staged export is kept after it was last written. The browser still reads a finished one for its
 * download, and another tab may still be writing one, so only older copies are cleared.
 */
const stagedExportGraceMs = 60_000

type StagedRemoval = 'removed' | 'kept' | 'locked'

/** Removes one staged export unless it's recent or locked. Any other failure is thrown. */
const removeStagedExport = async (directory: FileSystemDirectoryHandle, name: string): Promise<StagedRemoval> => {
  try {
    const { lastModified } = await (await directory.getFileHandle(name)).getFile()
    if (Date.now() - lastModified < stagedExportGraceMs) {
      return 'kept'
    }
    await directory.removeEntry(name)
    return 'removed'
  } catch (error) {
    if (error instanceof Error && error.name === 'NotFoundError') {
      return 'removed'
    }
    // A sync access handle another tab holds open locks the file.
    if (error instanceof Error && error.name === 'NoModificationAllowedError') {
      return 'locked'
    }
    throw error
  }
}

/**
 * Deletes the staged exports no one still needs: copies older than a minute that no tab is writing. Does nothing
 * where there is no origin private file system. A copy that can't be removed for another reason is logged and left.
 */
export const clearStagedExports = async (getDirectory = defaultDeps().getDirectory): Promise<void> => {
  if (!getDirectory) {
    return
  }
  const root = await getDirectory()
  const directory = await root.getDirectoryHandle(stagingDirectoryName).catch((error: unknown) => {
    if (error instanceof Error && error.name === 'NotFoundError') {
      return null
    }
    throw error
  })
  if (!directory) {
    return
  }
  const names: string[] = []
  for await (const name of (directory as StagingDirectory).keys()) {
    names.push(name)
  }
  const results = await Promise.allSettled(names.map((name) => removeStagedExport(directory, name)))
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn(`Could not remove the staged export ${names[index]}:`, result.reason)
    }
  })
}

/** The async iteration DOM's lib doesn't declare on a directory handle yet. */
type StagingDirectory = FileSystemDirectoryHandle & { keys: () => AsyncIterable<string> }

/**
 * Adds the error mapping and cancellation. A cancel can't abort the writable itself, because zip.js holds its lock
 * for every write, so it marks the sink aborted: the next chunk then fails, and the target discards what it wrote.
 * Aborting twice gives the same promise.
 */
const toSaveSink = (target: SinkTarget, isInMemory = false): SaveSink => {
  const state: { abort: Promise<void> | null } = { abort: null }
  const writable = new WritableStream<Uint8Array>({
    write: async (chunk) => {
      if (state.abort) {
        throw new DOMException('The export was cancelled.', 'AbortError')
      }
      try {
        await target.write(chunk)
      } catch (error) {
        throw toSaveError(error)
      }
    },
  })
  return {
    writable,
    isInMemory,
    finish: async () => {
      try {
        await writable.close()
        return await target.finish()
      } catch (error) {
        throw toSaveError(error)
      }
    },
    abort: () => {
      // The export is ending either way, so a partial file left behind is reported here rather than thrown.
      state.abort ??= target
        .abort()
        .catch((error: unknown) => console.error('A partial export may have been left behind:', error))
      return state.abort
    },
  }
}

const pickerTarget = async (
  name: string,
  mimeType: string,
  picker: NonNullable<SaveSinkDeps['showSaveFilePicker']>,
): Promise<SinkTarget> => {
  const extension = name.slice(name.lastIndexOf('.'))
  const handle = await picker({ suggestedName: name, types: [{ accept: { [mimeType]: [extension] } }] })
  const writer = (await handle.createWritable()).getWriter()
  return {
    write: (chunk) => writer.write(chunk),
    finish: async () => {
      await writer.close()
      return handle.name
    },
    abort: () => writer.abort(),
  }
}

const memoryTarget = (name: string, mimeType: string, deps: SaveSinkDeps): SinkTarget => {
  const parts: Blob[] = []
  return {
    write: async (chunk) => {
      parts.push(new Blob([new Uint8Array(chunk)]))
    },
    finish: async () => deps.saveBlob(name, new Blob(parts, { type: mimeType })),
    abort: async () => {
      parts.length = 0
    },
  }
}

/**
 * Talks to one staging worker, one request at a time. A worker that fails to load, crashes, or sends something it
 * can't decode rejects every pending request, and once it's closed every new request rejects at once, so no caller
 * waits forever.
 */
const stageClient = (worker: Worker) => {
  const pending = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()
  const state = { next: 0, closed: null as Error | null }
  const close = (error: Error) => {
    state.closed ??= error
    worker.terminate()
    pending.forEach(({ reject }) => reject(error))
    pending.clear()
  }
  worker.onmessage = ({ data }: MessageEvent<StageReply>) => {
    const request = pending.get(data.id)
    pending.delete(data.id)
    if (!request) {
      return
    }
    if (data.ok) {
      request.resolve()
      return
    }
    const error = new Error(data.message)
    error.name = data.name
    request.reject(error)
  }
  worker.onerror = (event) => {
    event.preventDefault()
    close(new Error(`The staging worker failed: ${event.message || 'it could not be loaded'}`))
  }
  worker.onmessageerror = () => close(new Error('The staging worker sent a message that could not be read.'))
  const send = (request: DistributiveOmit<StageRequest, 'id'>, transfer: Transferable[] = []): Promise<void> => {
    if (state.closed) {
      return Promise.reject(state.closed)
    }
    const id = state.next++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      worker.postMessage({ ...request, id }, transfer)
    })
  }
  return { send, close: () => close(new Error('The staging worker is closed.')), isClosed: () => state.closed !== null }
}

const stagedTarget = async (
  name: string,
  mimeType: string,
  getDirectory: () => Promise<FileSystemDirectoryHandle>,
  deps: SaveSinkDeps,
): Promise<SinkTarget> => {
  await clearStagedExports(getDirectory)
  const root = await getDirectory()
  const directory = await root.getDirectoryHandle(stagingDirectoryName, { create: true })
  const fileName = `${crypto.randomUUID()}.zip`
  const fileHandle = await directory.getFileHandle(fileName, { create: true })
  const worker = stageClient(deps.createStageWorker())
  const removeStaged = () =>
    directory.removeEntry(fileName).catch((error: unknown) => {
      console.warn('Could not remove the staged export:', error)
    })
  try {
    await worker.send({ type: 'open', path: [stagingDirectoryName, fileName] })
  } catch (error) {
    worker.close()
    await removeStaged()
    throw error
  }
  return {
    write: (chunk) => {
      const bytes = new Uint8Array(chunk)
      return worker.send({ type: 'write', bytes }, [bytes.buffer])
    },
    finish: async () => {
      // Closing the handle releases the file, so after this the main thread can read or remove it.
      await worker.send({ type: 'close' })
      worker.close()
      const saved = deps.saveBlob(name, new Blob([await fileHandle.getFile()], { type: mimeType }))
      // The download reads the file after this returns, so it's removed once the grace period has passed.
      setTimeout(removeStaged, stagedExportGraceMs)
      return saved
    },
    abort: async () => {
      if (!worker.isClosed()) {
        // The worker closes the handle and removes the file; a worker that can't answer is cut off instead.
        const removed = await worker.send({ type: 'abort' }).then(
          () => true,
          (error: unknown) => {
            console.warn('The staging worker could not discard the partial export:', error)
            return false
          },
        )
        worker.close()
        if (removed) {
          return
        }
      }
      await removeStaged()
    },
  }
}

/**
 * Gathers small writes into chunks of `size` bytes before handing them to `write`, so a native save makes a few large
 * calls rather than many small ones. `flush` sends what's left.
 */
const chunked = (size: number, write: (chunk: Uint8Array) => Promise<void>) => {
  const state = { buffer: new Uint8Array(size), filled: 0 }
  const flush = async () => {
    if (state.filled === 0) {
      return
    }
    const chunk = state.buffer.slice(0, state.filled)
    state.filled = 0
    await write(chunk)
  }
  const add = async (bytes: Uint8Array) => {
    const offset = { at: 0 }
    while (offset.at < bytes.length) {
      const taken = Math.min(size - state.filled, bytes.length - offset.at)
      state.buffer.set(bytes.subarray(offset.at, offset.at + taken), state.filled)
      state.filled += taken
      offset.at += taken
      if (state.filled === size) {
        await flush()
      }
    }
  }
  return { add, flush }
}

const mib = 1024 * 1024

/**
 * Chunk sizes per platform. Desktop sends raw IPC bodies, so a large chunk costs only one copy. Android sends base64
 * inside JSON, a third larger and held as a string, so its chunks stay small. iOS sits between: plugin-fs sends raw
 * bytes, but the webview there has the least memory.
 */
export const nativeChunkBytes = { desktop: 8 * mib, android: 1 * mib, ios: 4 * mib } as const

const platformUtils = (command: string) => `plugin:platform-utils|${command}`

/** Desktop and Android: the chunked-save commands, which suffix a taken name and mark or hide the file meanwhile. */
const commandTarget = async (
  name: string,
  mimeType: string,
  { platform, invoke }: NativeSaveDeps,
): Promise<SinkTarget> => {
  const begun = (await invoke(platformUtils('begin_save'), { name, mimeType })) as { id: number }
  const id = begun.id
  const isAndroid = platform === 'android'
  const chunks = chunked(isAndroid ? nativeChunkBytes.android : nativeChunkBytes.desktop, async (chunk) => {
    await (isAndroid
      ? invoke(platformUtils('append_save'), { id, data: uint8ArrayToBase64(new Uint8Array(chunk)) })
      : invoke(platformUtils('append_save'), chunk, { headers: { 'X-Save-Id': String(id) } }))
  })
  return {
    write: chunks.add,
    finish: async () => {
      await chunks.flush()
      const saved = (await invoke(platformUtils('finish_save'), { id })) as { name: string }
      if (isAndroid) {
        notifyMobileSave({ name: saved.name, platform: 'android' })
      }
      return saved.name
    },
    abort: async () => {
      try {
        await invoke(platformUtils('abort_save'), { id })
      } catch (error) {
        // A failed append or finish has already discarded the save; anything else is a file left in Downloads.
        if (toSaveError(error).code !== 'no_open_save') {
          throw error
        }
      }
    },
  }
}

/**
 * iOS: appends to a file plugin-fs created, empty, in `Documents`. Appends pass `create: false`, so a late chunk can't
 * bring a removed file back, and a cancel waits for the append in flight before removing the file. Removing is
 * granted only for `.zip` names (`ios-documents.json`), which every archive export saves under.
 */
const documentsTarget = async (name: string, { fs }: NativeSaveDeps): Promise<SinkTarget> => {
  const baseDir = BaseDirectory.Document
  const created = await createInDocuments(name, (candidate, options) =>
    fs.writeFile(candidate, new Uint8Array(), options),
  )
  const inFlight: { write: Promise<void> } = { write: Promise.resolve() }
  const chunks = chunked(nativeChunkBytes.ios, (chunk) => {
    inFlight.write = fs.writeFile(created, chunk, { baseDir, append: true, create: false })
    return inFlight.write
  })
  return {
    write: chunks.add,
    finish: async () => {
      await chunks.flush()
      notifyMobileSave({ name: created, platform: 'ios' })
      return created
    },
    abort: async () => {
      await inFlight.write.catch(() => {})
      await fs.remove(created, { baseDir })
    },
  }
}

const nativeTarget = async (name: string, mimeType: string, deps: SaveSinkDeps): Promise<SinkTarget> => {
  const native = await deps.loadNative()
  return native.platform === 'ios' ? documentsTarget(name, native) : commandTarget(name, mimeType, native)
}

/** OPFS staging, or memory when staging can't start, before any byte is written. */
const stagedOrMemoryTarget = async (
  name: string,
  mimeType: string,
  deps: SaveSinkDeps,
): Promise<{ target: SinkTarget; isInMemory: boolean }> => {
  const getDirectory = deps.getDirectory
  if (!getDirectory) {
    return { target: memoryTarget(name, mimeType, deps), isInMemory: true }
  }
  try {
    return { target: await stagedTarget(name, mimeType, getDirectory, deps), isInMemory: false }
  } catch (error) {
    console.warn('Could not stage the export in browser storage, so it is built in memory:', error)
    return { target: memoryTarget(name, mimeType, deps), isInMemory: true }
  }
}

/**
 * Opens a file to stream into. Must be called synchronously from the click handler: on Chromium the picker is the
 * first thing it awaits, which needs the user's activation. Rejects with an AbortError DOMException when the user
 * dismisses the picker. Inside Tauri it saves natively, chosen by platform before any picker check, so Windows'
 * webview, which has the picker, still gets the native save and its downloaded-from-the-internet mark.
 */
export const openSaveSink = async (
  request: { name: string; mimeType: string },
  deps: SaveSinkDeps = defaultDeps(),
): Promise<SaveSink> => {
  const name = safeFileNameString(request.name)
  if (deps.isTauri()) {
    try {
      return toSaveSink(await nativeTarget(name, request.mimeType, deps))
    } catch (error) {
      throw toSaveError(error)
    }
  }
  if (deps.showSaveFilePicker) {
    return toSaveSink(await pickerTarget(name, request.mimeType, deps.showSaveFilePicker))
  }
  const { target, isInMemory } = await stagedOrMemoryTarget(name, request.mimeType, deps)
  return toSaveSink(target, isInMemory)
}
