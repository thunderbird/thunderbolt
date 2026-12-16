/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'

import { initialsFor, isSignedIn, statusDotClass } from './user-menu-model'

describe('user menu model', () => {
  it('takes up to two initials from the name', () => {
    expect(initialsFor('Roby Saavedra', 'r@x.test')).toBe('RS')
    expect(initialsFor('Ana María López', 'a@x.test')).toBe('AM')
    expect(initialsFor('  Kim ', 'k@x.test')).toBe('K')
  })

  it('falls back to the email when there is no name', () => {
    expect(initialsFor('', 'rsaavedra@thunderbird.net')).toBe('R')
  })

  it('counts only real account states as signed in', () => {
    expect(isSignedIn('loading')).toBe(false)
    expect(isSignedIn('signed-out')).toBe(false)
    expect(isSignedIn('sync-off')).toBe(true)
    expect(isSignedIn('offline')).toBe(true)
  })

  it('shows a dot only when there is sync activity to report', () => {
    expect(statusDotClass('synced')).toContain('bg-success')
    expect(statusDotClass('offline')).toContain('bg-warning')
    expect(statusDotClass('connecting')).toContain('animate-pulse')
    expect(statusDotClass('sync-off')).toBeUndefined()
    expect(statusDotClass('signed-out')).toBeUndefined()
  })
})
