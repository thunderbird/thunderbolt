/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { invoke } from '@tauri-apps/api/core'
import { create } from 'zustand'
import { getIdentitySignal } from '@/lib/identity-lifetime'
import { isTauriDesktop } from '@/lib/platform'

export type ComputerConnection = { origin: string; generation: number }
type ComputerUseState = { connection: ComputerConnection | null }

// Deliberately not persisted: no controller credential, setting or authorization
// follows the user to another device or survives a webview restart.
export const useComputerUseStore = create<ComputerUseState>(() => ({ connection: null }))

/** Check the desktop platform and connection generation, not controller readiness or approval. */
export const isComputerUseCurrent = (generation: number) =>
  isTauriDesktop() && useComputerUseStore.getState().connection?.generation === generation

let removeIdentityListener: (() => void) | undefined

/** End local authority immediately; a request already dispatched may finish. */
export const disconnectComputerUse = async () => {
  useComputerUseStore.setState({ connection: null })
  removeIdentityListener?.()
  removeIdentityListener = undefined
  if (isTauriDesktop()) {
    await invoke('noca_disconnect')
  }
}

/** Connect only on an explicit settings action, with a native TLS/readiness check. */
const connectWith = async (origin: string, connect: () => Promise<number>) => {
  if (!isTauriDesktop()) {
    throw new Error('Computer use is only available on the desktop app.')
  }
  const identity = getIdentitySignal()
  await disconnectComputerUse()
  if (identity.aborted) {
    throw new Error('The account changed during connection.')
  }
  const cancel = () => {
    void disconnectComputerUse().catch(() => undefined)
  }
  identity.addEventListener('abort', cancel, { once: true })
  removeIdentityListener = () => identity.removeEventListener('abort', cancel)
  try {
    const generation = await connect()
    if (identity.aborted) {
      throw new Error('The account changed during connection.')
    }
    useComputerUseStore.setState({ connection: { origin, generation } })
  } catch (error) {
    await disconnectComputerUse()
    throw error
  }
}

/** Connect manually to a local controller with explicitly supplied credentials. */
export const connectComputerUse = (origin: string, token: string, caPem: string) =>
  connectWith(origin, () => invoke<number>('noca_connect', { origin, token, caPem }))

/** Use the setup helper's existing files; native code reads them only on request. */
export const connectInstalledComputerUse = () =>
  connectWith('https://localhost:8000', () => invoke<number>('noca_connect_installed'))

export type ComputerOperation =
  | { kind: 'windows' }
  | { kind: 'snapshot' | 'screenshot'; root_id: string }
  | { kind: 'revalidate_snapshot'; state_id: string; node_ref: string }
  | { kind: 'press'; state_id: string; node_ref: string }
  | { kind: 'set_text'; state_id: string; node_ref: string; text: string }
  | { kind: 'click'; state_id: string; x: number; y: number }
  | {
      kind: 'scroll'
      state_id: string
      x: number
      y: number
      direction: 'up' | 'down' | 'left' | 'right'
      amount: number
    }
  | { kind: 'type_text'; state_id: string; text: string }
  | { kind: 'key'; state_id: string; key: string }

/** Never uses HttpClient or the cloud proxy; only the privileged native webview can send these requests. */
export const requestComputerUse = (generation: number, operation: ComputerOperation): Promise<unknown> => {
  if (!isComputerUseCurrent(generation)) {
    throw new Error('NOCA is disconnected. Start a new turn after connecting.')
  }
  return invoke('noca_request', { generation, operation })
}
