/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useMemo } from 'react'
import { create } from 'zustand'

import { isDuration, type Duration, type Retention } from '../retention-model'

/**
 * In-memory retention per real session, for the in-app prototype only.
 * Nothing is persisted or synced; a reload resets every session to Keep. The
 * one real effect is discarding an incognito session, which deletes the chat
 * (see `IncognitoLeaveGuard`).
 */

export type SessionNotice = { id: number; retention: Retention }

type SessionRetention = { retention: Retention; lastDuration: Duration }

type SessionRetentionStore = {
  bySession: Record<string, SessionRetention>
  noticesBySession: Record<string, readonly SessionNotice[]>
  choose: (sessionId: string, retention: Retention) => void
  addNotice: (sessionId: string, retention: Retention) => void
  forget: (sessionId: string) => void
}

const defaults: SessionRetention = { retention: 'keep', lastDuration: '30d' }
const noNotices: readonly SessionNotice[] = []

export const useSessionRetentionStore = create<SessionRetentionStore>((set) => ({
  bySession: {},
  noticesBySession: {},
  choose: (sessionId, retention) =>
    set((state) => {
      const current = state.bySession[sessionId] ?? defaults
      return {
        bySession: {
          ...state.bySession,
          [sessionId]: { retention, lastDuration: isDuration(retention) ? retention : current.lastDuration },
        },
      }
    }),
  addNotice: (sessionId, retention) =>
    set((state) => {
      const existing = state.noticesBySession[sessionId] ?? noNotices
      return {
        noticesBySession: { ...state.noticesBySession, [sessionId]: [...existing, { id: existing.length, retention }] },
      }
    }),
  forget: (sessionId) =>
    set((state) => {
      const { [sessionId]: _retention, ...bySession } = state.bySession
      const { [sessionId]: _notices, ...noticesBySession } = state.noticesBySession
      return { bySession, noticesBySession }
    }),
}))

/** A session's retention and remembered duration; Keep until changed. */
export const useSessionRetention = (sessionId: string | null | undefined): SessionRetention =>
  useSessionRetentionStore((state) => (sessionId ? (state.bySession[sessionId] ?? defaults) : defaults))

/** The notices recorded for a session, oldest first. */
export const useSessionNotices = (sessionId: string | null | undefined): readonly SessionNotice[] =>
  useSessionRetentionStore((state) => (sessionId ? (state.noticesBySession[sessionId] ?? noNotices) : noNotices))

/** Ids of the sessions currently incognito, for keeping them out of lists. */
export const useIncognitoSessionIds = (): ReadonlySet<string> => {
  const bySession = useSessionRetentionStore((state) => state.bySession)
  return useMemo(
    () => new Set(Object.keys(bySession).filter((id) => bySession[id].retention === 'incognito')),
    [bySession],
  )
}
