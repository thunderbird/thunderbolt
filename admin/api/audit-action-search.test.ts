/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupI18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import { matchAuditActions } from './audit-action-search'

const english = setupI18n({ locale: 'en', messages: { en: {} } })

describe('matchAuditActions', () => {
  it('matches each word as the start of a word of the label', () => {
    expect(matchAuditActions(english, 'sign in')).toEqual(['auth.sign_in'])
    expect(matchAuditActions(english, 'SIGNED')).toEqual(['auth.sign_in', 'auth.sign_out'])
    expect(matchAuditActions(english, 'in sign')).toEqual(['auth.sign_in'])
    expect(matchAuditActions(english, 'igned')).toEqual([])
  })

  it('matches the code, reading dots and underscores as spaces', () => {
    expect(matchAuditActions(english, 'auth.sign_in')).toEqual(['auth.sign_in'])
    expect(matchAuditActions(english, 'local_group')).toEqual([
      'local_group.created',
      'local_group.updated',
      'local_group.deleted',
      'local_group.member_added',
      'local_group.member_removed',
    ])
  })

  it('matches the label as the active locale shows it, ignoring accents', () => {
    const french = setupI18n({ locale: 'fr', messages: { fr: { 'Signed in': 'Connecté' } } })
    expect(matchAuditActions(french, 'connecte')).toEqual(['auth.sign_in'])
    expect(matchAuditActions(french, 'CONNECTÉ')).toEqual(['auth.sign_in'])
  })

  it('matches nothing for a blank query or one that names no action', () => {
    expect(matchAuditActions(english, '  ')).toEqual([])
    expect(matchAuditActions(english, '.')).toEqual([])
    expect(matchAuditActions(english, 'ada lovelace')).toEqual([])
  })
})
