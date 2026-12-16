/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ChevronsUpDown, Loader2, UserRound } from 'lucide-react'
import type { ComponentProps } from 'react'

import { cn } from '@/lib/utils'

import { initialsFor, isSignedIn, prototypeUser, statusDotClass, type AccountState } from './user-menu-model'

const iconSize = 'size-[var(--icon-size-default)]'

/**
 * Initials avatar with an optional sync dot in the corner. The ring around the
 * dot matches the sidebar so it reads as a badge, not a stray circle.
 */
export const UserAvatar = ({ state, size = 'sm' }: { state: AccountState; size?: 'sm' | 'lg' }) => {
  const dot = statusDotClass(state)
  const box = size === 'lg' ? 'size-10 text-sm' : 'size-7 text-xs'
  if (!isSignedIn(state)) {
    return (
      <span
        className={cn(
          'flex shrink-0 items-center justify-center rounded-full border border-dashed border-muted-foreground/50 text-muted-foreground',
          box,
        )}
      >
        <UserRound className={size === 'lg' ? 'size-5' : 'size-4'} />
      </span>
    )
  }
  return (
    <span className={cn('relative flex shrink-0', box)}>
      <span className="flex size-full items-center justify-center rounded-full bg-brand-muted font-semibold text-brand-foreground [background-image:var(--gradient-brand-muted)]">
        {initialsFor(prototypeUser.name, prototypeUser.email)}
      </span>
      {dot && (
        <span
          aria-hidden="true"
          className={cn(
            'absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-sidebar',
            size === 'lg' ? 'size-3' : 'size-2.5',
            dot,
          )}
        />
      )}
    </span>
  )
}

type UserMenuTriggerProps = {
  state: AccountState
  /** Icon-only: the collapsed desktop rail. */
  collapsed?: boolean
  open?: boolean
  /** Signed out, the control either opens the menu or goes straight to sign-in; the name says which. */
  signedOutOpensMenu?: boolean
} & Omit<ComponentProps<'button'>, 'children'>

/**
 * The bottom-left account control. Signed in, it shows who you are; signed
 * out, it says "Sign in" in words. Sync health is only the avatar's dot, so
 * the control always answers "am I signed in?" first.
 */
export const UserMenuTrigger = ({
  state,
  collapsed = false,
  open = false,
  signedOutOpensMenu = false,
  className,
  ...props
}: UserMenuTriggerProps) => {
  const { t } = useLingui()
  const shape = collapsed
    ? 'size-[var(--touch-height-default)] justify-center'
    : 'h-[var(--touch-height-lg)] md:h-[var(--touch-height-default)] w-full gap-2 px-2'
  const base = cn(
    'flex min-w-0 cursor-pointer items-center rounded-xl text-[length:var(--font-size-body)] text-sidebar-foreground transition-colors outline-none',
    'hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring',
    open && 'bg-sidebar-accent',
    shape,
    className,
  )

  if (state === 'loading') {
    return (
      <div className={cn(base, 'cursor-default hover:bg-transparent')} aria-busy="true">
        <Loader2 className={cn(iconSize, 'shrink-0 animate-spin text-muted-foreground')} />
        {!collapsed && (
          <span className="truncate text-muted-foreground">
            <Trans>Loading…</Trans>
          </span>
        )}
      </div>
    )
  }

  if (!isSignedIn(state)) {
    return (
      <button
        type="button"
        aria-label={signedOutOpensMenu ? t`Account menu, not signed in` : t`Sign in`}
        className={base}
        {...props}
      >
        <UserAvatar state={state} />
        {!collapsed && (
          <span className="truncate font-medium">
            <Trans>Sign in</Trans>
          </span>
        )}
      </button>
    )
  }

  const name = prototypeUser.name
  return (
    <button type="button" aria-label={t`Account menu for ${name}`} className={base} {...props}>
      <UserAvatar state={state} />
      {!collapsed && (
        <>
          <span className="min-w-0 flex-1 truncate text-left font-medium">{name}</span>
          <ChevronsUpDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        </>
      )}
    </button>
  )
}
