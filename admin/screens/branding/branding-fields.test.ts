/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import { brandingColorTokens } from '@shared/branding'
import { colorTokenGroups, colorTokenLabels, mainColorTokens, unsetTokenHint } from './branding-fields'

describe('branding color fields', () => {
  it('lists every color token exactly once', () => {
    const listed = [...mainColorTokens, ...colorTokenGroups.flatMap((group) => group.tokens)]
    expect([...listed].sort()).toEqual([...brandingColorTokens].sort())
  })

  it('labels every color token', () => {
    expect(Object.keys(colorTokenLabels).sort()).toEqual([...brandingColorTokens].sort())
  })
})

describe('unsetTokenHint', () => {
  it('says Default when nothing it derives from is set', () => {
    expect(i18n._(unsetTokenHint('card', {}))).toBe('Default')
    expect(i18n._(unsetTokenHint('brand', {}))).toBe('Default')
  })

  it('names the source of a derived surface', () => {
    expect(i18n._(unsetTokenHint('card', { background: '#fff' }))).toBe('From background')
    expect(i18n._(unsetTokenHint('card-foreground', { foreground: '#000' }))).toBe('From text')
  })

  it('follows primary into brand, and brand into its gradient and text', () => {
    expect(i18n._(unsetTokenHint('brand', { primary: '#00f' }))).toBe('From primary')
    expect(i18n._(unsetTokenHint('sidebar-primary', { primary: '#00f' }))).toBe('From primary')
    expect(i18n._(unsetTokenHint('brand-gradient-start', { brand: '#00f' }))).toBe('Matches brand')
    expect(i18n._(unsetTokenHint('brand-foreground', { brand: '#00f' }))).toBe('Auto contrast')
    expect(i18n._(unsetTokenHint('primary-foreground', { primary: '#00f' }))).toBe('Auto contrast')
  })

  it('follows an explicit primary text into the sidebar and brand text', () => {
    const tokens = { primary: '#00f', 'primary-foreground': '#fff' }
    expect(i18n._(unsetTokenHint('sidebar-primary-foreground', tokens))).toBe('Matches primary text')
    expect(i18n._(unsetTokenHint('brand-foreground', tokens))).toBe('Matches primary text')
    expect(i18n._(unsetTokenHint('sidebar-primary-foreground', { primary: '#00f' }))).toBe('Auto contrast')
  })

  it('does not derive what background and text leave alone', () => {
    expect(i18n._(unsetTokenHint('chart-1', { background: '#fff' }))).toBe('Default')
  })
})
