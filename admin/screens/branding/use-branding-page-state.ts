/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { useEffect, useMemo, useReducer, useRef } from 'react'
import { useBlocker } from 'react-router'
import { useConfigStore } from '@/api/config-store'
import { useFormatters } from '@/i18n/use-formatters'
import { uint8ArrayToBase64 } from '@/crypto/primitives'
import { useLogoSourceStore } from '@/lib/branding-logo'
import { selectBranding } from '@/lib/branding-selectors'
import { useResolvedTheme } from '@/lib/theme-provider'
import type { BrandingLogoInput, FontDownloadStatus } from '@shared/admin-api'
import {
  brandingLogoMaxBytes,
  isBrandingLogoType,
  isGenericFontFamily,
  parseBranding,
  parseFontFamilies,
  parsePublicBranding,
  type BrandingFontToken,
} from '@shared/branding'
import type { MessageDescriptor } from '@lingui/core'
import { AdminApiError } from '../../api/client'
import { useAdminOrgBranding } from '../../api/use-admin-org-branding'
import {
  isDraftPath,
  modePath,
  readPath,
  sameDraft,
  sectionHasValues,
  sectionOfPath,
  themePath,
  withThemeTokens,
  type BrandingDraft,
  type BrandingSection,
  type DraftPath,
} from './branding-draft'
import { fieldErrorMessage, lengthDefaults, lengthSpecs, type LengthUnit } from './branding-fields'
import {
  brandingPageReducer,
  initialBrandingPageState,
  type BrandingPageAction,
  type BrandingPageState,
  type LogoMode,
} from './branding-page-reducer'
import type { LogoFile } from './logo-upload'

type LengthToken = keyof typeof lengthSpecs

/** Shown for a saved logo until the app has downloaded it. */
const blankImage = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw=='

const emptyBranding: BrandingDraft = {}

const sectionLabels: Record<BrandingSection, MessageDescriptor> = {
  identity: msg`Identity`,
  appearance: msg`Appearance`,
  colors: msg`Colors`,
  typography: msg`Typography`,
  shadows: msg`Shadows`,
  links: msg`Links`,
}

const modeLabels: Record<LogoMode, MessageDescriptor> = { light: msg`light mode`, dark: msg`dark mode` }

/** The mode a per-mode path (`cssVars.dark.primary`) belongs to. */
const modeOfPath = (path: string): LogoMode | undefined => {
  const mode = path.split('.')[1]
  return path.startsWith('cssVars.') && (mode === 'light' || mode === 'dark') ? mode : undefined
}

/** Pixels in one of a unit, taking a root of 16px; a length's bounds are written in its first unit. */
const pixelsPerUnit = { px: 1, rem: 16, em: 16, '%': 1 } as const satisfies Record<LengthUnit, number>

/**
 * The text a stepper press gives: the current number moved one step and kept inside the control's
 * bounds, which are written in its first unit and converted to the active one.
 */
export const stepLength = (text: string, direction: 1 | -1, token: LengthToken, unit: LengthUnit): string => {
  const spec = lengthSpecs[token]
  const current = Number(text)
  const scale = pixelsPerUnit[spec.units[0]] / pixelsPerUnit[unit]
  const from = text.trim() !== '' && Number.isFinite(current) ? current : lengthDefaults[token] * scale
  const stepped = +(from + direction * spec.step * scale).toFixed(3)
  return String(Math.min(Math.max(stepped, spec.min * scale), spec.max * scale))
}

/** A number text typed as a percentage, as the ratio stored; anything else is kept for the validator to refuse. */
export const toRatio = (text: string): string | undefined => {
  const trimmed = text.trim()
  if (trimmed === '') {
    return undefined
  }
  const percent = Number(trimmed)
  return Number.isFinite(percent) ? String(+(percent / 100).toFixed(4)) : trimmed
}

/** The percentage a stored opacity shows, or what was typed while it still reads back as the stored value. */
export const opacityText = (stored: string | undefined, typed: string | undefined): string => {
  if (typed !== undefined && toRatio(typed) === stored) {
    return typed
  }
  if (stored === undefined) {
    return ''
  }
  const ratio = Number(stored)
  return Number.isFinite(ratio) ? String(+(ratio * 100).toFixed(2)) : stored
}

/** Split a stored length such as `0.5rem` into its number text and unit. */
export const splitLength = (
  stored: string | undefined,
  units: readonly LengthUnit[],
): { text: string; unit?: LengthUnit } => {
  if (stored === undefined) {
    return { text: '' }
  }
  const unit = [...units].sort((a, b) => b.length - a.length).find((candidate) => stored.endsWith(candidate))
  return unit ? { text: stored.slice(0, -unit.length), unit } : { text: stored }
}

/** The file's bytes as base64. */
const toBase64 = async (file: File) => uint8ArrayToBase64(new Uint8Array(await file.arrayBuffer()))

/** The field path a validation issue refers to. */
const issuePath = (issue: string) => {
  const end = issue.indexOf(': ')
  return end === -1 ? issue : issue.slice(0, end)
}

/** The validation issues carried by an API error, if any. */
const invalidIssues = (error: unknown): string[] =>
  error instanceof AdminApiError && error.code === 'BRANDING_INVALID' && Array.isArray(error.body.issues)
    ? error.body.issues.filter((issue): issue is string => typeof issue === 'string')
    : []

/**
 * Everything the Branding page shows and does: the stored branding, the admin's draft over it, the live
 * preview, the validation errors, save, discard and the guard against leaving with unsaved edits.
 */
export const useBrandingPageState = () => {
  const { i18n, t } = useLingui()
  const formatters = useFormatters()
  const { branding: query, update } = useAdminOrgBranding()
  const initialMode = useResolvedTheme()
  const [state, dispatch] = useReducer(brandingPageReducer, initialMode, initialBrandingPageState)
  const logoSources = useLogoSourceStore((store) => store.sources)
  const appBranding = useConfigStore((store) => selectBranding(store.config))

  const saved = query.data?.branding
  const savedLogos = saved?.logo
  const base = useMemo<BrandingDraft>(() => {
    if (!query.data) {
      return emptyBranding
    }
    const { logo: _logo, ...rest } = query.data.branding
    return withThemeTokens(rest)
  }, [query.data])
  const values = state.draft ?? base
  const fontStatus = query.data?.fontStatus ?? {}

  const latest = useRef(state)
  latest.current = state

  // Anything edited after a failed save drops the error with it; a save in flight keeps its callbacks.
  const act = (action: BrandingPageAction) => {
    if (!update.isPending) {
      update.reset()
    }
    dispatch(action)
  }

  const releaseLogos = (modes: readonly LogoMode[]) => {
    for (const mode of modes) {
      const chosen = state.logos[mode]
      if (chosen?.kind === 'new') {
        URL.revokeObjectURL(chosen.src)
      }
    }
  }

  // The app previews the draft, and the theme mode it is edited in. Syncing an external store.
  const previewFonts = appBranding?.fonts
  const previewLogo = appBranding?.logo
  useEffect(() => {
    if (!query.data) {
      return
    }
    const { branding: draftBranding = {} } = parsePublicBranding(values)
    useConfigStore.getState().setBrandingPreview({
      branding: { ...draftBranding, fonts: previewFonts, logo: previewLogo },
      mode: state.editingMode,
    })
  }, [query.data, values, state.editingMode, previewFonts, previewLogo])

  useEffect(
    () => () => {
      useConfigStore.getState().setBrandingPreview(undefined)
      for (const chosen of Object.values(latest.current.logos)) {
        if (chosen?.kind === 'new') {
          URL.revokeObjectURL(chosen.src)
        }
      }
    },
    [],
  )

  const parsed = parseBranding(values)
  const clientIssues = parsed.ok ? [] : parsed.errors
  const serverIssues = invalidIssues(update.error)
  const errors: Record<DraftPath, string> = {}
  for (const issue of [...serverIssues, ...clientIssues]) {
    const path = issuePath(issue)
    if (isDraftPath(path)) {
      errors[path] ??= i18n._(fieldErrorMessage(path))
    }
  }

  const logosChanged = (['light', 'dark'] as const).some((mode) => {
    const logo = state.logos[mode]
    return logo?.kind === 'new' || (logo?.kind === 'removed' && savedLogos?.[mode] !== undefined)
  })
  const dirty = (state.draft !== undefined && !sameDraft(state.draft, base)) || logosChanged

  const logo = (mode: LogoMode): LogoFile | undefined => {
    const chosen = state.logos[mode]
    if (chosen?.kind === 'new') {
      return { src: chosen.src, name: chosen.file.name, size: chosen.file.size }
    }
    const stored = chosen ? undefined : savedLogos?.[mode]
    return stored && { src: logoSources[stored.file] ?? blankImage, name: stored.name, size: stored.size }
  }

  // The server refuses a dark logo without a light one, so the page says so before Save.
  const darkWithoutLight = logo('dark') !== undefined && logo('light') === undefined
  const canSave = dirty && clientIssues.length === 0 && !darkWithoutLight && !update.isPending

  const selectLogo = (mode: LogoMode, file: File) => {
    if (!isBrandingLogoType(file.type) || file.size > brandingLogoMaxBytes) {
      dispatch({ type: 'logoRejected' })
      return
    }
    releaseLogos([mode])
    act({ type: 'logoChanged', mode, logo: { kind: 'new', file, src: URL.createObjectURL(file) } })
  }

  const removeLogo = (mode: LogoMode) => {
    // An upload still saving becomes a saved logo, so its removal has to be recorded.
    const savesNow = update.isPending && state.logos[mode]?.kind === 'new'
    releaseLogos([mode])
    act({ type: 'logoChanged', mode, logo: savedLogos?.[mode] || savesNow ? { kind: 'removed' } : undefined })
  }

  const setText = (path: DraftPath, value: string | undefined) => act({ type: 'fieldEdited', base, path, value })

  const length = (path: DraftPath, token: LengthToken) => {
    const spec = lengthSpecs[token]
    const isOpacity = token === 'shadow-opacity'
    const stored = readPath(values, path)
    const split = splitLength(isOpacity ? undefined : stored, spec.units)
    const unit = state.units[path] ?? split.unit ?? spec.units[0]
    const text = isOpacity ? opacityText(stored, state.typed[path]) : split.text
    const compose = (next: string, withUnit: LengthUnit) => (next.trim() === '' ? undefined : `${next}${withUnit}`)
    const change = (next: string) =>
      isOpacity
        ? act({ type: 'fieldEdited', base, path, value: toRatio(next), typed: next })
        : act({ type: 'fieldEdited', base, path, value: compose(next, unit) })
    return {
      value: text,
      unit,
      onChange: change,
      onUnitChange: (next: LengthUnit) =>
        act({ type: 'fieldEdited', base, path, value: compose(text, next), unit: next }),
      onStep: (direction: 1 | -1) => change(stepLength(text, direction, token, unit)),
    }
  }

  const hasValues = (section: BrandingSection) =>
    sectionHasValues(values, section) ||
    (section === 'identity' && (logo('light') !== undefined || logo('dark') !== undefined))

  const resetSection = (section: BrandingSection) => {
    if (section === 'identity') {
      releaseLogos(['light', 'dark'])
    }
    act({ type: 'sectionCleared', base, section })
  }

  const resetAll = () => {
    releaseLogos(['light', 'dark'])
    act({ type: 'resetAll' })
  }

  const discard = () => {
    releaseLogos(['light', 'dark'])
    act({ type: 'discard' })
  }

  const toLogoInput = async (mode: LogoMode): Promise<BrandingLogoInput | undefined> => {
    const chosen = state.logos[mode]
    if (chosen?.kind === 'new') {
      return { name: chosen.file.name, type: chosen.file.type, data: await toBase64(chosen.file) }
    }
    const kept = chosen ? undefined : savedLogos?.[mode]
    return kept && { file: kept.file }
  }

  // Logos sent with a save are saved now, so a later Save must not upload them again.
  const settleSavedLogos = (sent: BrandingPageState) => {
    for (const mode of ['light', 'dark'] as const) {
      if (latest.current.logos[mode] === sent.logos[mode]) {
        releaseLogos([mode])
        dispatch({ type: 'logoChanged', mode })
      }
    }
  }

  const save = () => {
    const sent = state
    update.mutate(
      async () => {
        const [light, dark] = await Promise.all([toLogoInput('light'), toLogoInput('dark')])
        return { branding: values, logo: { ...(light && { light }), ...(dark && { dark }) } }
      },
      {
        onSuccess: () => {
          // Edits made while the save was in flight stay as a draft against the new saved values.
          if (latest.current.draft !== sent.draft || latest.current.logos !== sent.logos) {
            settleSavedLogos(sent)
            return
          }
          releaseLogos(['light', 'dark'])
          dispatch({ type: 'discard' })
        },
      },
    )
  }

  const leaveBlocker = useBlocker(
    ({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname,
  )

  // A save refused for a reason no field shows (a logo, the size cap, or the request itself) is told beside the buttons.
  const isFieldError = serverIssues.length > 0 && serverIssues.every((issue) => isDraftPath(issuePath(issue)))
  const saveError = update.error && !isFieldError ? update.error : null
  const invalidPath = clientIssues.map(issuePath).find(isDraftPath)
  const invalidSection = invalidPath && sectionOfPath(invalidPath)
  const invalidMode = invalidPath && modeOfPath(invalidPath)
  const sectionName = invalidSection ? i18n._(sectionLabels[invalidSection]) : ''
  const modeName = invalidMode ? i18n._(modeLabels[invalidMode]) : ''
  // The field may sit in the other editing mode or a collapsed group, so Save says why it is off.
  const invalidValueNotice = !invalidSection
    ? undefined
    : invalidMode
      ? t`Fix the invalid value in ${sectionName} (${modeName}) before saving.`
      : t`Fix the invalid value in ${sectionName} before saving.`
  const footerNotice = state.logoRejected
    ? t`That file can't be used. Choose an SVG, PNG, WebP or JPEG up to ${formatters.fileSize(brandingLogoMaxBytes)}.`
    : darkWithoutLight
      ? t`Add a light logo to use a dark one.`
      : invalidValueNotice
  const footerError = footerNotice ? null : saveError

  const fontStatusFor = (token: BrandingFontToken): FontDownloadStatus | undefined => {
    const names = parseFontFamilies(readPath(base, themePath(token)) ?? '') ?? []
    const family = names.find((name) => !isGenericFontFamily(name))
    return family && Object.hasOwn(fontStatus, family) ? fontStatus[family] : undefined
  }

  return {
    /** Loading and failed reads, before there is anything to edit. */
    query,
    values,
    errors,
    /** The text at a path of the draft, unless its error says it would not be applied. */
    validText: (path: DraftPath) => (errors[path] ? undefined : readPath(values, path)),
    editingMode: state.editingMode,
    setEditingMode: (mode: LogoMode) => dispatch({ type: 'editingModeChanged', mode }),
    text: (path: DraftPath) => readPath(values, path),
    setText,
    colorPath: (token: string) => modePath(state.editingMode, token),
    length,
    logo,
    selectLogo,
    removeLogo,
    fontStatusFor,
    hasValues,
    resetSection,
    resetAll,
    discard,
    save,
    dirty,
    canSave,
    isSaving: update.isPending,
    footerError,
    /** A problem with the chosen logos, caught before saving. */
    footerNotice,
    leaveBlocker,
  }
}

export type BrandingPageModel = ReturnType<typeof useBrandingPageState>
