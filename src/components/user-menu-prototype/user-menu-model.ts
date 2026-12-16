/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Model for the THU-1508 user-menu prototype. Nothing here reads real auth or
 * sync state; stories pick a state and the components render it.
 */

/** Every state the bottom-left account control can be in. */
export type AccountState = 'loading' | 'signed-out' | 'synced' | 'connecting' | 'offline' | 'sync-off'

/** What a signed-out click does: open the menu (with Sign in inside it), or go straight to sign-in. */
export type SignedOutBehavior = 'menu' | 'direct'

export const accountStates: readonly AccountState[] = [
  'loading',
  'signed-out',
  'synced',
  'connecting',
  'offline',
  'sync-off',
]

export const prototypeUser = { name: 'Roby Saavedra', email: 'rsaavedra@thunderbird.net' }

export const isSignedIn = (state: AccountState): boolean => state !== 'signed-out' && state !== 'loading'

/** Up to two initials from a display name, falling back to the email's first letter. */
export const initialsFor = (name: string, email: string): string => {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) {
    return email.charAt(0).toUpperCase()
  }
  return parts
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('')
}

/**
 * The avatar's status dot. Sync off shows no dot: being signed in without sync
 * is a normal state, not a warning, and the menu explains it.
 */
export const statusDotClass = (state: AccountState): string | undefined => {
  if (state === 'synced') {
    return 'bg-success'
  }
  if (state === 'connecting') {
    return 'bg-muted-foreground animate-pulse'
  }
  if (state === 'offline') {
    return 'bg-warning'
  }
  return undefined
}
