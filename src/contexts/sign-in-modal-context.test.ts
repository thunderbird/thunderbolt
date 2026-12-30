/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { shouldPromptReEnrollment, type ReEnrollmentCheckDeps } from './sign-in-modal-context'

/** Fully-eligible baseline: signed in, syncing, keyring missing. */
const eligible = (overrides: Partial<ReEnrollmentCheckDeps> = {}): ReEnrollmentCheckDeps => ({
  isSignedIn: true,
  syncEnabled: () => true,
  needsWizard: () => Promise.resolve(true),
  keyless: () => Promise.resolve(true),
  ...overrides,
})

describe('shouldPromptReEnrollment', () => {
  it('prompts a signed-in, syncing device whose keyring is gone', async () => {
    expect(await shouldPromptReEnrollment(eligible())).toBe(true)
  })

  it('offers setup after a successful sign-in even when sync was off', async () => {
    expect(await shouldPromptReEnrollment(eligible({ syncEnabled: () => false, syncRequested: true }))).toBe(true)
  })

  it('does not act on a pending sign-in until the session is authenticated', async () => {
    expect(await shouldPromptReEnrollment(eligible({ isSignedIn: false, syncRequested: true }))).toBe(false)
  })

  it('stays quiet when the keyring is intact', async () => {
    expect(await shouldPromptReEnrollment(eligible({ keyless: () => Promise.resolve(false) }))).toBe(false)
  })

  it('stays quiet for a device that kept its AK but lost its wrapped DEKs, which restores them itself', async () => {
    const deps = eligible({ needsWizard: () => Promise.resolve(true), keyless: () => Promise.resolve(false) })

    expect(await shouldPromptReEnrollment(deps)).toBe(false)
  })

  it('still offers the full wizard to that device when the sign-in asked for setup', async () => {
    const deps = eligible({
      syncRequested: true,
      needsWizard: () => Promise.resolve(true),
      keyless: () => Promise.resolve(false),
    })

    expect(await shouldPromptReEnrollment(deps)).toBe(true)
  })

  it('stays quiet while sync is off — nothing is replicating yet', async () => {
    expect(await shouldPromptReEnrollment(eligible({ syncEnabled: () => false }))).toBe(false)
  })

  it('stays quiet when signed out, so the wizard never calls unauthenticated', async () => {
    expect(await shouldPromptReEnrollment(eligible({ isSignedIn: false }))).toBe(false)
  })

  it('does not touch IndexedDB when an earlier condition already disqualifies', async () => {
    let probed = false
    const deps = eligible({
      syncEnabled: () => false,
      keyless: () => {
        probed = true
        return Promise.resolve(true)
      },
    })

    expect(await shouldPromptReEnrollment(deps)).toBe(false)
    expect(probed).toBe(false)
  })

  it('propagates a readiness-check failure so the caller can log it', async () => {
    const deps = eligible({ keyless: () => Promise.reject(new Error('idb unavailable')) })

    await expect(shouldPromptReEnrollment(deps)).rejects.toThrow('idb unavailable')
  })
})
