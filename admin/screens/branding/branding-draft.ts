/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { isRecord } from '@shared/lib/is-record'
import type { StoredBranding } from '@shared/admin-api'
import { brandingColorTokens, brandingFontTokens, brandingThemeToken, brandingThemeTokens } from '@shared/branding'

/** The branding the page edits: everything but the logos, which are files and tracked apart. */
export type BrandingDraft = Omit<StoredBranding, 'logo'>

export type BrandingSection = 'identity' | 'appearance' | 'colors' | 'typography' | 'shadows' | 'links'

/** A dotted path into the draft, which is also the key of a field's error: `cssVars.light.primary`. */
export type DraftPath = string

const shadowTokens = [
  'shadow-color',
  'shadow-opacity',
  'shadow-blur',
  'shadow-spread',
  'shadow-offset-x',
  'shadow-offset-y',
] as const

const appearanceTokens = ['radius', 'letter-spacing'] as const

/** The paths of a color token in one mode. */
export const modePath = (mode: 'light' | 'dark', token: string): DraftPath => `cssVars.${mode}.${token}`

/** The path of a mode-independent token (radius, letter spacing, fonts). */
export const themePath = (token: string): DraftPath => `cssVars.theme.${token}`

const sectionPaths: Record<Exclude<BrandingSection, 'identity'>, readonly DraftPath[]> = {
  appearance: ['defaultThemeMode', ...appearanceTokens.map(themePath)],
  colors: (['light', 'dark'] as const).flatMap((mode) => brandingColorTokens.map((token) => modePath(mode, token))),
  typography: brandingFontTokens.map(themePath),
  shadows: (['light', 'dark'] as const).flatMap((mode) => shadowTokens.map((token) => modePath(mode, token))),
  links: ['links.privacyPolicy', 'links.termsOfService', 'links.support'],
}

const fieldSections = ['appearance', 'colors', 'typography', 'shadows', 'links'] as const

/** The section whose fields hold a path, or undefined when no field has it. */
export const sectionOfPath = (path: DraftPath): BrandingSection | undefined => {
  if (path === 'appName') {
    return 'identity'
  }
  return fieldSections.find((section) => sectionPaths[section].includes(path))
}

/** Whether a path is one the page has a field for; any other validator issue has nowhere to show. */
export const isDraftPath = (path: string): boolean => sectionOfPath(path) !== undefined

/** Narrows a node to a draft object. */
const isDraft = (node: unknown): node is BrandingDraft => isRecord(node)

/** Drop empty strings, `undefined`s and the objects they leave empty. */
const prune = (node: unknown): unknown => {
  if (!isRecord(node)) {
    return node
  }
  const entries = Object.entries(node).flatMap(([key, value]) => {
    const pruned = prune(value)
    const isEmpty = pruned === undefined || pruned === '' || (isRecord(pruned) && Object.keys(pruned).length === 0)
    return isEmpty ? [] : [[key, pruned] as const]
  })
  return Object.fromEntries(entries)
}

/** The value at a dotted path, if it is a string. */
export const readPath = (draft: BrandingDraft, path: DraftPath): string | undefined => {
  const value = path.split('.').reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), draft)
  return typeof value === 'string' ? value : undefined
}

/** A copy of the draft with the value at a dotted path set, or removed when empty. */
export const setPath = (draft: BrandingDraft, path: DraftPath, value: string | undefined): BrandingDraft => {
  const keys = path.split('.')
  const next: Record<string, unknown> = structuredClone(draft)
  const parent = keys.slice(0, -1).reduce<Record<string, unknown>>((node, key) => {
    const child = isRecord(node[key]) ? node[key] : {}
    node[key] = child
    return child
  }, next)
  parent[keys[keys.length - 1]] = value
  const pruned = prune(next)
  return isDraft(pruned) ? pruned : {}
}

/** A copy of the draft with every path of a section cleared. Identity clears only the app name; its logos are files. */
export const clearSection = (draft: BrandingDraft, section: BrandingSection): BrandingDraft => {
  const paths = section === 'identity' ? ['appName'] : sectionPaths[section]
  return paths.reduce((current, path) => setPath(current, path, undefined), draft)
}

/** Whether a section's fields hold any value (identity: the app name only; the page adds its logos). */
export const sectionHasValues = (draft: BrandingDraft, section: BrandingSection): boolean => {
  const paths = section === 'identity' ? ['appName'] : sectionPaths[section]
  return paths.some((path) => readPath(draft, path) !== undefined)
}

/** The same JSON with its keys in order, so two drafts built in different orders compare equal. */
const canonical = (node: unknown): unknown =>
  isRecord(node)
    ? Object.fromEntries(
        Object.keys(node)
          .sort()
          .map((key) => [key, canonical(node[key])]),
      )
    : node

/** Whether two drafts hold the same values. */
export const sameDraft = (a: BrandingDraft, b: BrandingDraft): boolean =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))

/**
 * The draft with each mode-independent token (radius, letter spacing, fonts) moved into `cssVars.theme`.
 * A pasted tweakcn export repeats them in `light` and `dark`; the app reads `theme` first, so the copies
 * would otherwise keep applying after the admin edits or resets the field.
 */
export const withThemeTokens = (draft: BrandingDraft): BrandingDraft =>
  brandingThemeTokens.reduce((current, token) => {
    const value = brandingThemeToken(current, token)
    const moved = setPath(current, themePath(token), value)
    return setPath(setPath(moved, modePath('light', token), undefined), modePath('dark', token), undefined)
  }, draft)
