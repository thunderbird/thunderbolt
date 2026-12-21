/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useMemo, useSyncExternalStore } from 'react'
import { z } from 'zod'

const sessionEndedSchema = z.object({
  reason: z.literal('session_expired'),
  /** The account that was signed in, when this device still knew it. */
  email: z.string().optional(),
})

/**
 * A note that the server ended this device's session, kept until the next sign-in.
 *
 * An expired session leaves the local data in place, so without this note the app would look
 * signed in. It lives in localStorage so it outlasts a closed sign-in modal and a relaunch.
 */
export type SessionEnded = z.infer<typeof sessionEndedSchema>

const sessionEndedKey = 'thunderbolt_session_ended'
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener)
  const onStorage = (event: StorageEvent) => {
    if (event.key === sessionEndedKey || event.key === null) {
      listener()
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', onStorage)
  }
}

const readRaw = () => localStorage.getItem(sessionEndedKey)

const parse = (raw: string | null): SessionEnded | null => {
  if (!raw) {
    return null
  }
  try {
    return sessionEndedSchema.safeParse(JSON.parse(raw)).data ?? null
  } catch {
    return null
  }
}

/** The stored note, or null when the session did not end on this device. */
export const getSessionEnded = (): SessionEnded | null => parse(readRaw())

/** Record that the server rejected this device's session, naming the account when known. */
export const markSessionEnded = (email?: string): void => {
  const note: SessionEnded = { reason: 'session_expired', email }
  try {
    localStorage.setItem(sessionEndedKey, JSON.stringify(note))
  } catch (error) {
    // The caller still clears the refused token and stops sync. A full storage costs only the notice.
    console.warn('Could not record the ended session:', error)
    return
  }
  notify()
}

/** Forget the note. Called when a new session is stored. */
export const clearSessionEnded = (): void => {
  if (readRaw() === null) {
    return
  }
  localStorage.removeItem(sessionEndedKey)
  notify()
}

/** The stored note, kept in step with sign-ins and expiries in this tab and others. */
export const useSessionEnded = (): SessionEnded | null => {
  const raw = useSyncExternalStore(subscribe, readRaw)
  return useMemo(() => parse(raw), [raw])
}
