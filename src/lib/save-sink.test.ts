/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it, mock, spyOn } from 'bun:test'
import { i18n } from '@/i18n'
import { SaveError, saveErrorMessage, subscribeToMobileSaves, toSaveError } from './download'
import {
  clearStagedExports,
  nativeChunkBytes,
  openSaveSink,
  type NativeSaveDeps,
  type SaveSinkDeps,
  type StageRequest,
} from './save-sink'

const bytesOf = async (blob: Blob) => [...new Uint8Array(await blob.arrayBuffer())]

/** A save picker whose file collects what is written to it. */
const fakePicker = () => {
  const written: number[] = []
  const state = { closed: false, aborted: false }
  const showSaveFilePicker = mock(async () => ({
    name: 'picked.zip',
    createWritable: async () =>
      new WritableStream<Uint8Array>({
        write: (chunk) => void written.push(...chunk),
        close: () => void (state.closed = true),
        abort: () => void (state.aborted = true),
      }),
  }))
  return { showSaveFilePicker, written, state }
}

type FakeWorker = Worker & { terminate: ReturnType<typeof mock> }

/**
 * A worker answering every staging request, writing into `file`. `failOpen` refuses the open; `crashOn` makes the
 * worker fail (as a load error or a crash does) instead of answering that request type.
 */
const fakeStageWorker = (
  file: { bytes: number[] },
  { failOpen = false, crashOn }: { failOpen?: boolean; crashOn?: StageRequest['type'] } = {},
): FakeWorker => {
  const worker = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    onmessageerror: null,
    terminate: mock(() => {}),
    postMessage: (request: StageRequest) => {
      if (request.type === crashOn) {
        queueMicrotask(() => worker.onerror?.({ message: 'crashed', preventDefault: () => {} } as ErrorEvent))
        return
      }
      if (request.type === 'write') {
        file.bytes.push(...request.bytes)
      }
      const reply =
        failOpen && request.type === 'open'
          ? { id: request.id, ok: false, name: 'NoModificationAllowedError', message: 'locked' }
          : { id: request.id, ok: true }
      queueMicrotask(() => worker.onmessage?.({ data: reply } as MessageEvent))
    },
  }
  return worker as unknown as FakeWorker
}

/** A staged export already in the directory: how long ago it was written, and the error removing it raises. */
type Staged = { ageMs: number; removeError?: string }

/** An origin private file system whose `exports` directory holds `staged` at first. */
const fakeDirectory = (file: { bytes: number[] }, staged: Record<string, Staged> = {}) => {
  const removed: string[] = []
  const entries = new Map<string, Staged>(Object.entries(staged))
  const exportsDirectory = {
    keys: async function* () {
      yield* entries.keys()
    },
    getFileHandle: async (name: string) => {
      const existing = entries.get(name) ?? { ageMs: 0 }
      entries.set(name, existing)
      return {
        getFile: async () =>
          new File([new Uint8Array(file.bytes)], 'staged.zip', { lastModified: Date.now() - existing.ageMs }),
      }
    },
    removeEntry: async (name: string) => {
      const removeError = entries.get(name)?.removeError
      if (removeError) {
        throw new DOMException(removeError, removeError)
      }
      entries.delete(name)
      removed.push(`exports/${name}`)
    },
  }
  const root = { getDirectoryHandle: async () => exportsDirectory }
  return { getDirectory: async () => root as unknown as FileSystemDirectoryHandle, removed }
}

const deps = (overrides: Partial<SaveSinkDeps>): SaveSinkDeps => ({
  isTauri: () => false,
  loadNative: async () => {
    throw new Error('not in Tauri')
  },
  showSaveFilePicker: undefined,
  getDirectory: undefined,
  createStageWorker: () => {
    throw new Error('no worker')
  },
  saveBlob: (name) => name,
  ...overrides,
})

const writeAll = async (writable: WritableStream<Uint8Array>, chunks: number[][]) => {
  const writer = writable.getWriter()
  for (const chunk of chunks) {
    await writer.write(new Uint8Array(chunk))
  }
  writer.releaseLock()
}

type InvokeCall = { command: string; args?: Record<string, unknown> | Uint8Array; headers?: Record<string, string> }

/** A Tauri app on `platform`: records every native call and answers the chunked-save commands. */
const fakeNative = (platform: 'macos' | 'android' | 'ios', fail: Partial<Record<string, unknown>> = {}) => {
  const calls: InvokeCall[] = []
  const writes: Array<{ path: string; bytes: number[]; append?: boolean; createNew?: boolean }> = []
  const removed: string[] = []
  const answers: Record<string, unknown> = {
    'plugin:platform-utils|begin_save': { id: 7, name: 'backup.zip' },
    'plugin:platform-utils|finish_save': { name: 'backup (1).zip' },
  }
  const native: NativeSaveDeps = {
    platform,
    invoke: async (command, args, options) => {
      calls.push({ command, args, headers: options?.headers })
      if (command in fail) {
        throw fail[command]
      }
      return answers[command]
    },
    fs: {
      writeFile: async (path, data, options) => {
        if (options.createNew && writes.some((write) => write.path === path)) {
          throw new Error('file exists')
        }
        writes.push({ path, bytes: [...data], append: options.append, createNew: options.createNew })
      },
      remove: async (path) => void removed.push(path),
    },
  }
  return { native, calls, writes, removed }
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve))

const nativeSink = (native: NativeSaveDeps) =>
  openSaveSink(
    { name: 'backup:1.zip', mimeType: 'application/zip' },
    deps({ isTauri: () => true, loadNative: async () => native }),
  )

describe('native saves', () => {
  it('streams a desktop save as raw chunks under its save id, without ever using the picker', async () => {
    const { native, calls } = fakeNative('macos')
    const picker = fakePicker()
    const sink = await openSaveSink(
      { name: 'backup:1.zip', mimeType: 'application/zip' },
      deps({ isTauri: () => true, loadNative: async () => native, showSaveFilePicker: picker.showSaveFilePicker }),
    )
    await writeAll(sink.writable, [[1, 2], [3]])
    expect(await sink.finish()).toBe('backup (1).zip')

    expect(picker.showSaveFilePicker).not.toHaveBeenCalled()
    expect(calls[0]).toEqual({
      command: 'plugin:platform-utils|begin_save',
      args: { name: 'backup 1.zip', mimeType: 'application/zip' },
      headers: undefined,
    })
    // Small writes are gathered into one chunk.
    expect(calls[1]).toEqual({
      command: 'plugin:platform-utils|append_save',
      args: new Uint8Array([1, 2, 3]),
      headers: { 'X-Save-Id': '7' },
    })
    expect(calls[2].command).toBe('plugin:platform-utils|finish_save')
  })

  it('splits a large desktop write into chunks of the desktop size', async () => {
    const { native, calls } = fakeNative('macos')
    const sink = await nativeSink(native)
    const writer = sink.writable.getWriter()
    await writer.write(new Uint8Array(nativeChunkBytes.desktop + 5))
    writer.releaseLock()
    await sink.finish()
    const sizes = calls
      .filter(({ command }) => command.endsWith('append_save'))
      .map(({ args }) => (args as Uint8Array).length)
    expect(sizes).toEqual([nativeChunkBytes.desktop, 5])
  })

  it('sends Android chunks as base64 and tells the phone where the file went', async () => {
    const { native, calls } = fakeNative('android')
    const saved: string[] = []
    const unsubscribe = subscribeToMobileSaves(({ name }) => void saved.push(name))
    try {
      const sink = await nativeSink(native)
      await writeAll(sink.writable, [[1, 2, 3]])
      await sink.finish()
    } finally {
      unsubscribe()
    }
    expect(calls[1]).toEqual({
      command: 'plugin:platform-utils|append_save',
      args: { id: 7, data: 'AQID' },
      headers: undefined,
    })
    expect(saved).toEqual(['backup (1).zip'])
  })

  it('appends iOS chunks to a new file in Documents, under the next free name', async () => {
    const { native, writes } = fakeNative('ios')
    await native.fs.writeFile('backup 1.zip', new Uint8Array(), { baseDir: 0, createNew: true })
    const sink = await nativeSink(native)
    await writeAll(sink.writable, [[9, 8]])
    expect(await sink.finish()).toBe('backup 1 (1).zip')
    expect(writes.slice(1)).toEqual([
      { path: 'backup 1 (1).zip', bytes: [], append: undefined, createNew: true },
      { path: 'backup 1 (1).zip', bytes: [9, 8], append: true, createNew: undefined },
    ])
  })

  it('discards a cancelled save on each platform', async () => {
    for (const platform of ['macos', 'android'] as const) {
      const command = fakeNative(platform)
      await (await nativeSink(command.native)).abort()
      expect(command.calls.at(-1)).toEqual({
        command: 'plugin:platform-utils|abort_save',
        args: { id: 7 },
        headers: undefined,
      })
    }

    const ios = fakeNative('ios')
    await (await nativeSink(ios.native)).abort()
    expect(ios.removed).toEqual(['backup 1.zip'])
  })

  it('waits for the iOS append in flight before removing a cancelled file, and appends never create it', async () => {
    const { native, removed } = fakeNative('ios')
    const order: string[] = []
    const pending: { release: () => void } = { release: () => {} }
    const writeFile = native.fs.writeFile
    native.fs.writeFile = async (path, data, options) => {
      if (options.append) {
        expect(options.create).toBe(false)
        await new Promise<void>((resolve) => (pending.release = resolve))
        order.push('append landed')
      }
      return writeFile(path, data, options)
    }
    native.fs.remove = async (path) => {
      order.push('removed')
      removed.push(path)
    }
    const sink = await nativeSink(native)
    const writer = sink.writable.getWriter()
    const writing = writer.write(new Uint8Array(nativeChunkBytes.ios))
    await flushMicrotasks()

    const aborting = sink.abort()
    await flushMicrotasks()
    expect(order).toEqual([])
    pending.release()
    await Promise.allSettled([writing, aborting])

    expect(order).toEqual(['append landed', 'removed'])
  })

  it('fails the next write once aborted, as an AbortError', async () => {
    const { native } = fakeNative('macos')
    const sink = await nativeSink(native)
    await sink.abort()
    const error = await writeAll(sink.writable, [[1]]).catch((caught: unknown) => caught)
    expect((error as Error).name).toBe('AbortError')
  })

  it('surfaces a refused chunk as a save error', async () => {
    const { native } = fakeNative('macos', {
      'plugin:platform-utils|append_save': { code: 'write_failed', message: 'No space left on device (os error 28)' },
    })
    const sink = await nativeSink(native)
    const writer = sink.writable.getWriter()
    const error = await writer.write(new Uint8Array(nativeChunkBytes.desktop)).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SaveError)
    expect(i18n._(saveErrorMessage(error as SaveError))).toBe('There is not enough free space on this device.')
  })

  it('treats a save the app already discarded as aborted, and reports a file left in Downloads', async () => {
    const logged = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const gone = fakeNative('android', {
        'plugin:platform-utils|abort_save': { code: 'no_open_save', message: 'No save 7 is open' },
      })
      await (await nativeSink(gone.native)).abort()
      expect(logged).not.toHaveBeenCalled()

      const stuck = fakeNative('macos', {
        'plugin:platform-utils|abort_save': { code: 'write_failed', message: 'Permission denied' },
      })
      await (await nativeSink(stuck.native)).abort()
      expect(String(logged.mock.calls[0][0])).toContain('partial export may have been left behind')
    } finally {
      logged.mockRestore()
    }
  })

  it('reports a refused start in plain words', async () => {
    const { native } = fakeNative('android', {
      'plugin:platform-utils|begin_save': {
        code: 'needs_android_10',
        message: 'Saving files needs Android 10 or later',
      },
    })
    const error = await nativeSink(native).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SaveError)
    expect(i18n._(saveErrorMessage(error as SaveError))).toBe('Saving files needs Android 10 or later.')
  })
})

describe('openSaveSink', () => {
  it('streams into the picked file and names it as the picker did', async () => {
    const picker = fakePicker()
    const sink = await openSaveSink(
      { name: 'backup:1.zip', mimeType: 'application/zip' },
      deps({ showSaveFilePicker: picker.showSaveFilePicker }),
    )
    expect(picker.showSaveFilePicker).toHaveBeenCalledWith({
      suggestedName: 'backup 1.zip',
      types: [{ accept: { 'application/zip': ['.zip'] } }],
    })
    await writeAll(sink.writable, [[1, 2], [3]])
    expect(await sink.finish()).toBe('picked.zip')
    expect(picker.written).toEqual([1, 2, 3])
    expect(picker.state.closed).toBe(true)
  })

  it('rejects with the AbortError when the picker is dismissed', async () => {
    const dismissed = new DOMException('The user aborted a request.', 'AbortError')
    const error = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({ showSaveFilePicker: async () => Promise.reject(dismissed) }),
    ).catch((caught: unknown) => caught)
    expect(error).toBe(dismissed)
  })

  it('aborts the picked file, once', async () => {
    const picker = fakePicker()
    const sink = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({ showSaveFilePicker: picker.showSaveFilePicker }),
    )
    await sink.abort()
    await sink.abort()
    expect(picker.state.aborted).toBe(true)
  })

  it('stages in browser storage, then hands the staged file to the browser', async () => {
    const file = { bytes: [] as number[] }
    const directory = fakeDirectory(file)
    const worker = fakeStageWorker(file)
    const saved: Blob[] = []
    const sink = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({
        getDirectory: directory.getDirectory,
        createStageWorker: () => worker,
        saveBlob: (name, blob) => {
          saved.push(blob)
          return name
        },
      }),
    )
    expect(directory.removed).toEqual([])
    await writeAll(sink.writable, [[4, 5], [6]])
    expect(await sink.finish()).toBe('a.zip')
    expect(await bytesOf(saved[0])).toEqual([4, 5, 6])
    expect(saved[0].type).toBe('application/zip')
    expect(worker.terminate).toHaveBeenCalled()
  })

  it('removes the staged copy once the download has had its grace period', async () => {
    const timers: Array<{ run: () => void; ms: number | undefined }> = []
    const setTimeoutSpy = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => {
      timers.push({ run, ms })
      return 0
    }) as unknown as typeof setTimeout)
    try {
      const file = { bytes: [] as number[] }
      const directory = fakeDirectory(file)
      const sink = await openSaveSink(
        { name: 'a.zip', mimeType: 'application/zip' },
        deps({ getDirectory: directory.getDirectory, createStageWorker: () => fakeStageWorker(file) }),
      )
      await sink.finish()
      expect(directory.removed).toEqual([])
      const [timer] = timers
      expect(timer.ms).toBe(60_000)
      timer.run()
      await Promise.resolve()
      expect(directory.removed).toHaveLength(1)
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it('builds the file in memory when staging cannot open the file', async () => {
    const file = { bytes: [] as number[] }
    const directory = fakeDirectory(file)
    const saved: Blob[] = []
    const sink = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({
        getDirectory: directory.getDirectory,
        createStageWorker: () => fakeStageWorker(file, { failOpen: true }),
        saveBlob: (name, blob) => {
          saved.push(blob)
          return name
        },
      }),
    )
    expect(directory.removed.some((name) => name.startsWith('exports/'))).toBe(true)
    expect(sink.isInMemory).toBe(true)
    await writeAll(sink.writable, [[7], [8]])
    await sink.finish()
    expect(await bytesOf(saved[0])).toEqual([7, 8])
  })

  it('builds the file in memory where there is no browser storage', async () => {
    const saved: Blob[] = []
    const sink = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({
        getDirectory: async () => Promise.reject(new Error('SecurityError')),
        saveBlob: (name, blob) => {
          saved.push(blob)
          return name
        },
      }),
    )
    await writeAll(sink.writable, [[9]])
    await sink.finish()
    expect(await bytesOf(saved[0])).toEqual([9])
  })

  it('reports a full disk as a save error in plain words', async () => {
    const sink = await openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({
        showSaveFilePicker: async () => ({
          name: 'a.zip',
          createWritable: async () =>
            new WritableStream<Uint8Array>({
              write: () => {
                throw new DOMException('Quota exceeded', 'QuotaExceededError')
              },
            }),
        }),
      }),
    )
    const error = await writeAll(sink.writable, [[1]]).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SaveError)
    expect((error as SaveError).code).toBe('no_space')
    expect(i18n._(saveErrorMessage(error as SaveError))).toBe('There is not enough free space on this device.')
  })
})

describe('clearStagedExports', () => {
  it('does nothing without browser storage', async () => {
    await clearStagedExports(undefined)
  })

  it('does nothing when no export was ever staged', async () => {
    const missing = async () =>
      ({
        getDirectoryHandle: async () => {
          throw new DOMException('missing', 'NotFoundError')
        },
      }) as unknown as FileSystemDirectoryHandle
    await clearStagedExports(missing)
  })

  it('removes old staged exports, keeps recent and locked ones, and logs any other failure', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const directory = fakeDirectory(
        { bytes: [] },
        {
          'old.zip': { ageMs: 120_000 },
          'downloading.zip': { ageMs: 5_000 },
          'locked.zip': { ageMs: 120_000, removeError: 'NoModificationAllowedError' },
          'gone.zip': { ageMs: 120_000, removeError: 'NotFoundError' },
          'broken.zip': { ageMs: 120_000, removeError: 'SecurityError' },
        },
      )
      await clearStagedExports(directory.getDirectory)
      expect(directory.removed).toEqual(['exports/old.zip'])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('broken.zip')
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the staging worker', () => {
  const stagedSink = async (
    worker: FakeWorker,
    directory: ReturnType<typeof fakeDirectory>,
    saveBlob: SaveSinkDeps['saveBlob'] = (name) => name,
  ) =>
    openSaveSink(
      { name: 'a.zip', mimeType: 'application/zip' },
      deps({ getDirectory: directory.getDirectory, createStageWorker: () => worker, saveBlob }),
    )

  it('rejects a write it never answers when it crashes, and the abort still removes the file', async () => {
    const file = { bytes: [] as number[] }
    const directory = fakeDirectory(file)
    const sink = await stagedSink(fakeStageWorker(file, { crashOn: 'write' }), directory)

    await expect(writeAll(sink.writable, [[1]])).rejects.toThrow('The staging worker failed: crashed')
    await sink.abort()
    expect(directory.removed.filter((name) => name.endsWith('.zip'))).toHaveLength(1)
  })

  it('falls back to memory when the worker fails to load', async () => {
    const file = { bytes: [] as number[] }
    const saved: Blob[] = []
    const sink = await stagedSink(fakeStageWorker(file, { crashOn: 'open' }), fakeDirectory(file), (name, blob) => {
      saved.push(blob)
      return name
    })
    await writeAll(sink.writable, [[3]])
    await sink.finish()
    expect(await bytesOf(saved[0])).toEqual([3])
    expect(file.bytes).toEqual([])
  })

  it('settles an abort after a failed finish, removing the staged file from the main thread', async () => {
    const file = { bytes: [] as number[] }
    const directory = fakeDirectory(file)
    const worker = fakeStageWorker(file)
    const sink = await stagedSink(worker, directory, () => {
      throw new Error('blob refused')
    })
    await writeAll(sink.writable, [[1]])

    await expect(sink.finish()).rejects.toThrow('blob refused')
    await sink.abort()
    expect(directory.removed.filter((name) => name.endsWith('.zip'))).toHaveLength(1)
    expect(worker.terminate).toHaveBeenCalled()
  })

  it('gives a second abort the same promise', async () => {
    const file = { bytes: [] as number[] }
    const sink = await stagedSink(fakeStageWorker(file), fakeDirectory(file))
    expect(sink.abort()).toBe(sink.abort())
  })
})

describe('toSaveError', () => {
  it('keeps native rejection codes and maps a browser quota error', () => {
    expect(toSaveError({ code: 'names_taken', message: 'taken' }).code).toBe('names_taken')
    expect(toSaveError(new DOMException('full', 'QuotaExceededError')).code).toBe('no_space')
    expect(toSaveError('weird').message).toBe('weird')
  })

  it('maps an unwrapped quota error too', () => {
    expect(i18n._(saveErrorMessage(new DOMException('full', 'QuotaExceededError')))).toBe(
      'There is not enough free space on this device.',
    )
  })
})
