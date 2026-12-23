/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { isMacDesktop } from '@/lib/platform'

export type LocalFilesGrant = { generation: number; root: string; chatThreadId: string }
export type LocalFileOperation =
  | { kind: 'list' | 'read' | 'create_directory'; path: string }
  | { kind: 'create_file'; path: string; content: string }
  | { kind: 'overwrite_file'; path: string; content: string; expected_sha256: string }

// Non-persistent, device-local authority. Neither the folder nor grant is synced.
export const useLocalFilesStore = create<{ grant: LocalFilesGrant | null; picking: boolean }>(() => ({
  grant: null,
  picking: false,
}))
let removeIdentityListener: (() => void) | undefined
let epoch = 0

/** A turn may only use the exact still-active folder grant for its own chat. */
export const isLocalFilesCurrent = (generation: number, chatThreadId: string) => {
  const grant = useLocalFilesStore.getState().grant
  return isMacDesktop() && grant?.generation === generation && grant.chatThreadId === chatThreadId
}

/** Clear frontend authority immediately and close the native root descriptor. */
export const revokeLocalFiles = async () => {
  epoch++
  useLocalFilesStore.setState({ grant: null })
  removeIdentityListener?.()
  removeIdentityListener = undefined
  if (isMacDesktop()) {
    await invoke('local_files_revoke')
  }
}

/** Request a genuine native directory selection from the chat composer. Cancel preserves the existing grant. */
export const chooseLocalFiles = async (chatThreadId: string, message: string, prompt: string) => {
  if (!isMacDesktop() || useLocalFilesStore.getState().picking) {
    return
  }
  const identity = getIdentitySignal()
  const attempt = epoch
  if (identity.aborted) {
    return
  }
  if (!removeIdentityListener) {
    const cancel = () => {
      void revokeLocalFiles().catch(() => undefined)
    }
    identity.addEventListener('abort', cancel, { once: true })
    removeIdentityListener = () => identity.removeEventListener('abort', cancel)
  }
  useLocalFilesStore.setState({ picking: true })
  try {
    const grant = await invoke<Omit<LocalFilesGrant, 'chatThreadId'> | null>('local_files_grant', {
      chatThreadId,
      message,
      prompt,
    })
    if (identity.aborted || attempt !== epoch || !grant) {
      return
    }
    useLocalFilesStore.setState({ grant: { ...grant, chatThreadId } })
  } finally {
    useLocalFilesStore.setState({ picking: false })
  }
}

/** Native code validates chat, scope and generation again at dispatch. */
export const requestLocalFiles = (
  generation: number,
  chatThreadId: string,
  operation: LocalFileOperation,
): Promise<unknown> => {
  if (!isLocalFilesCurrent(generation, chatThreadId)) {
    throw new Error('Folder access has changed.')
  }
  return invoke('local_files_request', { generation, chatThreadId, operation })
}
