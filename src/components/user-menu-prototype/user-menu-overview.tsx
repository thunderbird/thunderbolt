/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { Loader2 } from 'lucide-react'

import { SyncStateIcon } from '@/components/sidebar-footer'
import type { PowerSyncConnectionStatus } from '@/hooks/use-powersync-status'

import { accountStates, prototypeUser, type AccountState } from './user-menu-model'
import { UserMenuTrigger } from './user-menu-trigger'

const stateLabels: Record<AccountState, MessageDescriptor> = {
  loading: msg`Session loading`,
  'signed-out': msg`Signed out / standalone`,
  synced: msg`Signed in, synced`,
  connecting: msg`Signed in, connecting`,
  offline: msg`Signed in, offline`,
  'sync-off': msg`Signed in, sync off`,
}

/** The inputs today's footer derives its single icon from, per state. */
const todayInputs: Record<
  Exclude<AccountState, 'loading'>,
  { isLoggedIn: boolean; syncEnabled: boolean; connectionStatus: PowerSyncConnectionStatus }
> = {
  'signed-out': { isLoggedIn: false, syncEnabled: false, connectionStatus: 'not-configured' },
  synced: { isLoggedIn: true, syncEnabled: true, connectionStatus: 'connected' },
  connecting: { isLoggedIn: true, syncEnabled: true, connectionStatus: 'connecting' },
  offline: { isLoggedIn: true, syncEnabled: true, connectionStatus: 'disconnected' },
  'sync-off': { isLoggedIn: true, syncEnabled: false, connectionStatus: 'not-configured' },
}

/** Today's control, reproduced with the real `SyncStateIcon` so the comparison stays honest. */
const TodayControl = ({ state, collapsed }: { state: AccountState; collapsed: boolean }) => {
  if (state === 'loading') {
    return (
      <span className="flex items-center gap-2 px-3 text-muted-foreground">
        <Loader2 className="size-[var(--icon-size-default)] animate-spin" />
        {!collapsed && <Trans>Loading…</Trans>}
      </span>
    )
  }
  const inputs = todayInputs[state]
  return (
    <span className="flex h-[var(--touch-height-default)] items-center gap-2 rounded-full px-3">
      <SyncStateIcon {...inputs} />
      {!collapsed && inputs.isLoggedIn && <span className="truncate">{prototypeUser.name}</span>}
    </span>
  )
}

/**
 * Every account state side by side: today's footer control, the proposed
 * control in the open sidebar, and both in the collapsed rail. The point it
 * makes: today "signed out" and "signed in, sync off" look identical.
 */
export const UserMenuOverview = () => {
  const { i18n } = useLingui()
  const columns = [msg`State`, msg`Today`, msg`Proposed`, msg`Today, collapsed`, msg`Proposed, collapsed`]
  return (
    <div className="min-h-screen bg-background p-8 text-foreground">
      <h1 className="text-xl font-semibold">
        <Trans>Bottom-left account control, every state</Trans>
      </h1>
      <p className="mt-1 max-w-2xl text-[length:var(--font-size-sm)] text-muted-foreground">
        <Trans>
          Today one cloud glyph carries both sign-in and sync, so signed out and signed in with sync off look the same.
          The proposal shows identity first and moves sync to a dot on the avatar.
        </Trans>
      </p>
      <div className="mt-6 overflow-hidden rounded-2xl border border-border bg-sidebar">
        <div className="grid grid-cols-[12rem_14rem_16rem_8rem_8rem] items-center gap-x-4 border-b border-border px-4 py-2 text-xs font-medium text-muted-foreground">
          {columns.map((column) => (
            <span key={column.id}>{i18n._(column)}</span>
          ))}
        </div>
        {accountStates.map((state) => (
          <div
            key={state}
            className="grid grid-cols-[12rem_14rem_16rem_8rem_8rem] items-center gap-x-4 border-b border-border/60 px-4 py-2 text-[length:var(--font-size-body)] text-sidebar-foreground last:border-b-0"
          >
            <span className="text-[length:var(--font-size-sm)] text-muted-foreground">
              {i18n._(stateLabels[state])}
            </span>
            <TodayControl state={state} collapsed={false} />
            <UserMenuTrigger state={state} signedOutOpensMenu tabIndex={-1} />
            <TodayControl state={state} collapsed />
            <UserMenuTrigger state={state} collapsed signedOutOpensMenu tabIndex={-1} />
          </div>
        ))}
      </div>
    </div>
  )
}
