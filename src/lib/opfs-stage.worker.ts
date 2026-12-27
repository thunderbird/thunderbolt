/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Writes a staged export into the origin private file system. Only a dedicated worker can open a sync access handle,
 * which is the one OPFS write path Safari has. See `save-sink.ts` for the protocol's other side.
 */

import type { StageReply, StageRequest } from './save-sink'

type SyncAccessHandle = {
  write: (buffer: Uint8Array, options: { at: number }) => number
  flush: () => void
  close: () => void
}

type SyncFileHandle = FileSystemFileHandle & { createSyncAccessHandle: () => Promise<SyncAccessHandle> }

type OpenFile = { directory: FileSystemDirectoryHandle; name: string; handle: SyncAccessHandle; at: number }

const state: { file: OpenFile | null } = { file: null }

/**
 * Writes all of `bytes` at `at` and returns the offset after them. A sync access handle may write fewer bytes than
 * asked, so the rest is retried; a write that makes no progress means storage is full.
 */
export const writeFully = (handle: Pick<SyncAccessHandle, 'write'>, bytes: Uint8Array, at: number): number => {
  const end = at + bytes.byteLength
  let offset = at
  while (offset < end) {
    const written = handle.write(bytes.subarray(offset - at), { at: offset })
    if (written <= 0) {
      throw new DOMException('Not enough storage to stage the export.', 'QuotaExceededError')
    }
    offset += written
  }
  return offset
}

const openFile = async (path: readonly string[]): Promise<OpenFile> => {
  const name = path[path.length - 1]
  const root = await navigator.storage.getDirectory()
  const directory = await path
    .slice(0, -1)
    .reduce<
      Promise<FileSystemDirectoryHandle>
    >(async (parent, part) => (await parent).getDirectoryHandle(part), Promise.resolve(root))
  const fileHandle = (await directory.getFileHandle(name)) as SyncFileHandle
  return { directory, name, handle: await fileHandle.createSyncAccessHandle(), at: 0 }
}

const requireFile = (): OpenFile => {
  if (!state.file) {
    throw new Error('No staged file is open.')
  }
  return state.file
}

const handle = async (request: StageRequest): Promise<void> => {
  switch (request.type) {
    case 'open':
      state.file = await openFile(request.path)
      return
    case 'write': {
      const file = requireFile()
      file.at = writeFully(file.handle, request.bytes, file.at)
      return
    }
    case 'close': {
      const file = requireFile()
      file.handle.flush()
      file.handle.close()
      state.file = null
      return
    }
    case 'abort': {
      const file = state.file
      state.file = null
      if (file) {
        file.handle.close()
        await file.directory.removeEntry(file.name)
      }
      return
    }
    default:
      throw new Error(`Unknown staging request: ${(request as { type: unknown }).type}`)
  }
}

self.onmessage = async ({ data }: MessageEvent<StageRequest>) => {
  try {
    await handle(data)
    self.postMessage({ id: data.id, ok: true } satisfies StageReply)
  } catch (error) {
    const { name, message } = error instanceof Error ? error : { name: 'Error', message: String(error) }
    self.postMessage({ id: data.id, ok: false, name, message } satisfies StageReply)
  }
}
