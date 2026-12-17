/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { brandTokens, derivedSurfaces, primaryTokens, shadowDefaults } from '@/lib/branding'
import {
  brandingColorTokens,
  defaultRadiusRem,
  nameMaxLength,
  type BrandingColorToken,
  type BrandingModeTokens,
} from '@shared/branding'

/** The colors most themes change, shown above the fold. */
export const mainColorTokens = [
  'background',
  'foreground',
  'brand',
  'brand-gradient-start',
  'primary',
  'border',
  'destructive',
  'ring',
] as const satisfies readonly BrandingColorToken[]

/** The remaining colors, grouped, each fill before its foreground so the two sit side by side. */
export const colorTokenGroups = [
  {
    id: 'surfaces',
    label: msg`Surfaces and text`,
    tokens: [
      'card',
      'card-foreground',
      'popover',
      'popover-foreground',
      'secondary',
      'secondary-foreground',
      'muted',
      'muted-foreground',
      'accent',
      'accent-foreground',
      'primary-foreground',
      'brand-foreground',
      'input',
      'border-strong',
    ],
  },
  {
    id: 'sidebar',
    label: msg`Sidebar`,
    tokens: [
      'sidebar',
      'sidebar-foreground',
      'sidebar-primary',
      'sidebar-primary-foreground',
      'sidebar-accent',
      'sidebar-accent-foreground',
      'sidebar-border',
      'sidebar-ring',
    ],
  },
  { id: 'charts', label: msg`Charts`, tokens: ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'] },
  {
    id: 'status',
    label: msg`Status`,
    tokens: ['success', 'success-foreground', 'warning', 'warning-foreground', 'destructive-foreground'],
  },
] as const satisfies readonly { id: string; label: MessageDescriptor; tokens: readonly BrandingColorToken[] }[]

export const colorTokenLabels: Record<BrandingColorToken, MessageDescriptor> = {
  background: msg`Background`,
  foreground: msg`Text`,
  card: msg`Card`,
  'card-foreground': msg`Card text`,
  popover: msg`Popover`,
  'popover-foreground': msg`Popover text`,
  primary: msg`Primary`,
  'primary-foreground': msg`Primary text`,
  secondary: msg`Secondary`,
  'secondary-foreground': msg`Secondary text`,
  muted: msg`Muted`,
  'muted-foreground': msg`Muted text`,
  accent: msg`Accent`,
  'accent-foreground': msg`Accent text`,
  destructive: msg`Destructive`,
  'destructive-foreground': msg`Destructive text`,
  border: msg`Border`,
  input: msg`Input`,
  ring: msg`Focus ring`,
  'chart-1': msg`Chart 1`,
  'chart-2': msg`Chart 2`,
  'chart-3': msg`Chart 3`,
  'chart-4': msg`Chart 4`,
  'chart-5': msg`Chart 5`,
  sidebar: msg`Sidebar`,
  'sidebar-foreground': msg`Sidebar text`,
  'sidebar-primary': msg`Sidebar primary`,
  'sidebar-primary-foreground': msg`Sidebar primary text`,
  'sidebar-accent': msg`Sidebar accent`,
  'sidebar-accent-foreground': msg`Sidebar accent text`,
  'sidebar-border': msg`Sidebar border`,
  'sidebar-ring': msg`Sidebar focus ring`,
  brand: msg`Brand`,
  'brand-gradient-start': msg`Brand gradient start`,
  'brand-foreground': msg`Brand text`,
  'border-strong': msg`Strong border`,
  success: msg`Success`,
  'success-foreground': msg`Success text`,
  warning: msg`Warning`,
  'warning-foreground': msg`Warning text`,
}

export type LengthUnit = 'px' | 'rem' | 'em' | '%'

export type LengthSpec = { units: readonly LengthUnit[]; min: number; max: number; step: number }

/** Bounds for each length control, in its first unit. */
export const lengthSpecs = {
  radius: { units: ['rem', 'px'], min: 0, max: 2, step: 0.125 },
  'letter-spacing': { units: ['em', 'rem', 'px'], min: -0.1, max: 0.2, step: 0.005 },
  'shadow-opacity': { units: ['%'], min: 0, max: 100, step: 5 },
  'shadow-blur': { units: ['px', 'rem'], min: 0, max: 50, step: 1 },
  'shadow-spread': { units: ['px', 'rem'], min: -50, max: 50, step: 1 },
  'shadow-offset-x': { units: ['px', 'rem'], min: -50, max: 50, step: 1 },
  'shadow-offset-y': { units: ['px', 'rem'], min: -50, max: 50, step: 1 },
} as const satisfies Record<string, LengthSpec>

const derivedSurfaceTokens = new Set(Object.keys(derivedSurfaces('light')))

/** Whether every given token has a value in the mode. */
const isSet = (modeTokens: BrandingModeTokens, ...tokens: BrandingColorToken[]) =>
  tokens.some((token) => modeTokens[token] !== undefined)

/**
 * What an unset color falls back to, for its placeholder. Reads the fills the app derives
 * (`primaryTokens`, `brandTokens`, `derivedSurfaces` in `src/lib/branding.ts`), so the hint follows them.
 */
export const unsetTokenHint = (token: BrandingColorToken, modeTokens: BrandingModeTokens): MessageDescriptor => {
  const primary = primaryTokens(modeTokens)
  const brand = brandTokens(modeTokens)
  if (token === 'brand' && brand.brand) {
    return msg`From primary`
  }
  if (token === 'brand-gradient-start' && brand['brand-gradient-start']) {
    return msg`Matches brand`
  }
  if (token === 'brand-foreground' && brand['brand-foreground']) {
    const followsPrimary = isSet(modeTokens, 'primary-foreground') && !isSet(modeTokens, 'brand')
    return followsPrimary ? msg`Matches primary text` : msg`Auto contrast`
  }
  if (token === 'primary-foreground' && primary['primary-foreground']) {
    return msg`Auto contrast`
  }
  if (token === 'sidebar-primary-foreground' && primary['sidebar-primary-foreground']) {
    return isSet(modeTokens, 'primary-foreground') ? msg`Matches primary text` : msg`Auto contrast`
  }
  if (token === 'sidebar-primary' && primary['sidebar-primary']) {
    return msg`From primary`
  }
  if (derivedSurfaceTokens.has(token) && isSet(modeTokens, 'background', 'foreground')) {
    return token.endsWith('-foreground') ? msg`From text` : msg`From background`
  }
  return msg`Default`
}

/** What each length control shows while unset, in its first unit; the stepper starts from it. */
export const lengthDefaults: Record<keyof typeof lengthSpecs, number> = {
  radius: defaultRadiusRem,
  'letter-spacing': 0,
  'shadow-opacity': Number(shadowDefaults['shadow-opacity']) * 100,
  'shadow-blur': parseFloat(shadowDefaults['shadow-blur']),
  'shadow-spread': parseFloat(shadowDefaults['shadow-spread']),
  'shadow-offset-x': parseFloat(shadowDefaults['shadow-offset-x']),
  'shadow-offset-y': parseFloat(shadowDefaults['shadow-offset-y']),
}

const colorTokenSet = new Set<string>([...brandingColorTokens, 'shadow-color'])

const fieldErrors = {
  appName: msg`Enter a name of 1 to ${nameMaxLength} characters.`,
  color: msg`Enter a hex, rgb(), hsl(), oklch() or oklab() color.`,
  link: msg`Enter a web link starting with http:// or https://.`,
  support: msg`Enter a web link starting with http:// or https://, or a mailto: address.`,
  font: msg`Enter font names separated by commas, using letters, digits, spaces and hyphens.`,
  opacity: msg`Enter a percentage from 0 to 100.`,
  radius: msg`Enter a number of 0 or more.`,
  length: msg`Enter a number.`,
  other: msg`This value isn't valid.`,
} as const satisfies Record<string, MessageDescriptor>

/**
 * The message for a field the validator refused, chosen by the field's kind. The validator's own wording
 * is English and names the token, so the page shows this instead.
 *
 * @param path - The field's dotted path, such as `cssVars.light.primary`.
 */
export const fieldErrorMessage = (path: string): MessageDescriptor => {
  const token = path.slice(path.lastIndexOf('.') + 1)
  if (path === 'appName') {
    return fieldErrors.appName
  }
  if (path === 'links.support') {
    return fieldErrors.support
  }
  if (path.startsWith('links.')) {
    return fieldErrors.link
  }
  if (colorTokenSet.has(token)) {
    return fieldErrors.color
  }
  if (token.startsWith('font-')) {
    return fieldErrors.font
  }
  if (token === 'shadow-opacity') {
    return fieldErrors.opacity
  }
  if (token === 'radius') {
    return fieldErrors.radius
  }
  return Object.hasOwn(lengthSpecs, token) ? fieldErrors.length : fieldErrors.other
}
