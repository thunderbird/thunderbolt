/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useReducer } from 'react'

import {
  effectiveRetention,
  isDuration,
  type DefaultSource,
  type Duration,
  type OrgPolicy,
  type Retention,
  type RetentionKind,
} from './retention-model'

/** Why a transcript line appeared: the chat started under a rule, or the member changed it. */
export type NoticeCause = 'org' | 'project' | 'change'
export type Notice = { id: number; retention: Retention; cause: NoticeCause }

type State = {
  retention: Retention
  /** Remembered so switching back to auto-delete restores the last duration. */
  lastDuration: Duration
  notices: readonly Notice[]
  /** Effective retention when a live-editing surface opened; compared on close. */
  openedWith: Retention | undefined
}

type Action =
  | { type: 'choose'; retention: Retention }
  | { type: 'chooseKind'; kind: RetentionKind }
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'commit'; retention: Retention }

type Config = {
  policy: OrgPolicy
  defaultSource: DefaultSource
  defaultRetention: Retention
  /** A surface already open on first paint still records its change when it closes. */
  startOpen: boolean
}

const withDuration = (state: State, retention: Retention): State => ({
  ...state,
  retention,
  lastDuration: isDuration(retention) ? retention : state.lastDuration,
})

const retentionForKind = (kind: RetentionKind, lastDuration: Duration): Retention =>
  kind === 'auto' ? lastDuration : kind

const appendNotice = (notices: readonly Notice[], retention: Retention): readonly Notice[] => [
  ...notices,
  { id: notices.length, retention, cause: 'change' },
]

const initialNotices = ({ policy, defaultSource, defaultRetention }: Config): readonly Notice[] => {
  if (policy !== 'none') {
    return [{ id: 0, retention: effectiveRetention(defaultRetention, policy), cause: 'org' }]
  }
  if (defaultSource === 'project') {
    return [{ id: 0, retention: defaultRetention, cause: 'project' }]
  }
  return []
}

const reducer =
  (policy: OrgPolicy) =>
  (state: State, action: Action): State => {
    if (action.type === 'choose') {
      return withDuration(state, action.retention)
    }
    if (action.type === 'chooseKind') {
      return withDuration(state, retentionForKind(action.kind, state.lastDuration))
    }
    if (action.type === 'open') {
      return { ...state, openedWith: effectiveRetention(state.retention, policy) }
    }
    if (action.type === 'close') {
      const now = effectiveRetention(state.retention, policy)
      const changed = state.openedWith !== undefined && state.openedWith !== now
      return { ...state, openedWith: undefined, notices: changed ? appendNotice(state.notices, now) : state.notices }
    }
    const next = withDuration(state, action.retention)
    const changed = effectiveRetention(state.retention, policy) !== effectiveRetention(action.retention, policy)
    return changed ? { ...next, notices: appendNotice(state.notices, action.retention) } : next
  }

/**
 * State for one prototype chat. Popovers and panels edit live and leave a
 * single transcript line when they close; the modal edits a draft and commits
 * on Save. Either way, one decision produces one line, not one per click.
 */
export const useRetentionPrototypeState = (config: Config) => {
  const [state, dispatch] = useReducer(reducer(config.policy), config, (initial) => ({
    retention: initial.defaultRetention,
    lastDuration: isDuration(initial.defaultRetention) ? initial.defaultRetention : '30d',
    notices: initialNotices(initial),
    openedWith: initial.startOpen ? effectiveRetention(initial.defaultRetention, initial.policy) : undefined,
  }))

  return {
    retention: effectiveRetention(state.retention, config.policy),
    lastDuration: state.lastDuration,
    notices: state.notices,
    choose: (retention: Retention) => dispatch({ type: 'choose', retention }),
    chooseKind: (kind: RetentionKind) => dispatch({ type: 'chooseKind', kind }),
    open: () => dispatch({ type: 'open' }),
    close: () => dispatch({ type: 'close' }),
    commit: (retention: Retention) => dispatch({ type: 'commit', retention }),
  }
}

export type RetentionPrototypeState = ReturnType<typeof useRetentionPrototypeState>
