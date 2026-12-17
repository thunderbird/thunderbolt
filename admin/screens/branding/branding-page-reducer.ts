/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { clearSection, setPath, type BrandingDraft, type BrandingSection, type DraftPath } from './branding-draft'
import type { LengthUnit } from './branding-fields'

export type LogoMode = 'light' | 'dark'

/** A logo the admin chose (held as an object URL for the preview), or a saved one they removed. */
export type LogoDraft = { kind: 'new'; file: File; src: string } | { kind: 'removed' }

export type BrandingPageState = {
  /** The edited branding; unset until the first edit, so `values` follow the saved ones until then. */
  draft?: BrandingDraft
  logos: Partial<Record<LogoMode, LogoDraft>>
  /** The mode the colors and shadows show, and the app previews. */
  editingMode: LogoMode
  /** The unit picked for a length, which an empty field has nowhere else to keep. */
  units: Record<DraftPath, LengthUnit>
  /** What was typed in a field whose stored form differs from its text (opacity: 10 is stored as 0.1). */
  typed: Record<DraftPath, string>
  /** The last chosen file was refused (wrong type or too big). */
  logoRejected: boolean
}

export type BrandingPageAction =
  | { type: 'fieldEdited'; base: BrandingDraft; path: DraftPath; value?: string; unit?: LengthUnit; typed?: string }
  | { type: 'sectionCleared'; base: BrandingDraft; section: BrandingSection }
  | { type: 'resetAll' }
  | { type: 'logoChanged'; mode: LogoMode; logo?: LogoDraft }
  | { type: 'logoRejected' }
  | { type: 'editingModeChanged'; mode: LogoMode }
  | { type: 'discard' }

const allLogosRemoved: BrandingPageState['logos'] = { light: { kind: 'removed' }, dark: { kind: 'removed' } }

/** The page state before any edit, editing the given logo mode. */
export const initialBrandingPageState = (editingMode: LogoMode): BrandingPageState => ({
  logos: {},
  editingMode,
  units: {},
  typed: {},
  logoRejected: false,
})

/** Every change to the Branding page's draft, so the page state hook only decides what to dispatch. */
export const brandingPageReducer = (state: BrandingPageState, action: BrandingPageAction): BrandingPageState => {
  if (action.type === 'editingModeChanged') {
    return { ...state, editingMode: action.mode }
  }
  if (action.type === 'discard') {
    return initialBrandingPageState(state.editingMode)
  }
  if (action.type === 'logoRejected') {
    return { ...state, logoRejected: true }
  }
  const settled = { ...state, logoRejected: false }
  if (action.type === 'resetAll') {
    return { ...settled, draft: {}, logos: allLogosRemoved, typed: {} }
  }
  if (action.type === 'logoChanged') {
    const others = action.mode === 'light' ? { dark: settled.logos.dark } : { light: settled.logos.light }
    return { ...settled, logos: { ...others, ...(action.logo && { [action.mode]: action.logo }) } }
  }
  if (action.type === 'sectionCleared') {
    return {
      ...settled,
      draft: clearSection(settled.draft ?? action.base, action.section),
      logos: action.section === 'identity' ? allLogosRemoved : settled.logos,
      typed: {},
    }
  }
  return {
    ...settled,
    draft: setPath(settled.draft ?? action.base, action.path, action.value),
    units: action.unit ? { ...settled.units, [action.path]: action.unit } : settled.units,
    typed:
      action.typed === undefined
        ? withoutKey(settled.typed, action.path)
        : { ...settled.typed, [action.path]: action.typed },
  }
}

/** A copy of the record without `key`. */
const withoutKey = (record: Record<string, string>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))
