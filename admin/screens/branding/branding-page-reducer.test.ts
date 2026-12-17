/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { brandingPageReducer, initialBrandingPageState } from './branding-page-reducer'

const file = new File(['x'], 'a.png', { type: 'image/png' })

describe('brandingPageReducer', () => {
  it('starts without a draft, in the given mode', () => {
    const state = initialBrandingPageState('dark')
    expect(state.draft).toBeUndefined()
    expect(state.editingMode).toBe('dark')
  })

  it('edits over the saved base and prunes emptied values', () => {
    const base = { appName: 'Acme' }
    const edited = brandingPageReducer(initialBrandingPageState('light'), {
      type: 'fieldEdited',
      base,
      path: 'cssVars.light.primary',
      value: '#fff',
    })
    expect(edited.draft).toEqual({ appName: 'Acme', cssVars: { light: { primary: '#fff' } } })
    const emptied = brandingPageReducer(edited, { type: 'fieldEdited', base, path: 'cssVars.light.primary' })
    expect(emptied.draft).toEqual({ appName: 'Acme' })
  })

  it('keeps typed text and the picked unit beside the draft', () => {
    const state = brandingPageReducer(initialBrandingPageState('light'), {
      type: 'fieldEdited',
      base: {},
      path: 'x',
      unit: 'px',
      typed: '1.',
    })
    expect(state.units.x).toBe('px')
    expect(state.typed.x).toBe('1.')
  })

  it('clears a section, and the identity section removes both logos', () => {
    const base = { appName: 'Acme', cssVars: { light: { primary: '#fff' }, dark: { primary: '#000' } } }
    const colors = brandingPageReducer(initialBrandingPageState('light'), {
      type: 'sectionCleared',
      base,
      section: 'colors',
    })
    expect(colors.draft).toEqual({ appName: 'Acme' })
    const identity = brandingPageReducer(initialBrandingPageState('light'), {
      type: 'sectionCleared',
      base,
      section: 'identity',
    })
    expect(identity.draft?.appName).toBeUndefined()
    expect(identity.logos).toEqual({ light: { kind: 'removed' }, dark: { kind: 'removed' } })
  })

  it('resets everything and discards back to nothing', () => {
    const reset = brandingPageReducer(initialBrandingPageState('dark'), { type: 'resetAll' })
    expect(reset.draft).toEqual({})
    expect(reset.logos.light).toEqual({ kind: 'removed' })
    const discarded = brandingPageReducer(reset, { type: 'discard' })
    expect(discarded).toEqual(initialBrandingPageState('dark'))
  })

  it('sets and unsets one logo without touching the other', () => {
    const chosen = { kind: 'new' as const, file, src: 'blob:1' }
    const both = brandingPageReducer(
      brandingPageReducer(initialBrandingPageState('light'), { type: 'logoChanged', mode: 'light', logo: chosen }),
      { type: 'logoChanged', mode: 'dark', logo: { kind: 'removed' } },
    )
    expect(both.logos).toEqual({ light: chosen, dark: { kind: 'removed' } })
    expect(brandingPageReducer(both, { type: 'logoChanged', mode: 'light' }).logos).toEqual({
      dark: { kind: 'removed' },
    })
  })

  it('flags a refused logo until the next change', () => {
    const rejected = brandingPageReducer(initialBrandingPageState('light'), { type: 'logoRejected' })
    expect(rejected.logoRejected).toBe(true)
    expect(brandingPageReducer(rejected, { type: 'logoChanged', mode: 'light' }).logoRejected).toBe(false)
  })

  it('switches the editing mode', () => {
    expect(
      brandingPageReducer(initialBrandingPageState('light'), { type: 'editingModeChanged', mode: 'dark' }).editingMode,
    ).toBe('dark')
  })
})
