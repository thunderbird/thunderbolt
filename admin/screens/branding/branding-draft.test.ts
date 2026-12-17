/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { isDraftPath, sectionOfPath } from './branding-draft'

describe('draft paths', () => {
  it('knows the path of every field and the section it sits in', () => {
    expect(sectionOfPath('appName')).toBe('identity')
    expect(sectionOfPath('cssVars.dark.primary')).toBe('colors')
    expect(sectionOfPath('cssVars.light.shadow-blur')).toBe('shadows')
    expect(sectionOfPath('cssVars.theme.font-sans')).toBe('typography')
    expect(sectionOfPath('links.support')).toBe('links')
  })

  it('refuses a path no field has', () => {
    expect(isDraftPath('branding')).toBe(false)
    expect(isDraftPath('logo.light')).toBe(false)
    expect(isDraftPath('cssVars.light.shadow-nope')).toBe(false)
  })
})
