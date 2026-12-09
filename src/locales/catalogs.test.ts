/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { formatter } from '@lingui/format-po-gettext'
import { negotiableLocales, sourceLocale } from '@shared/i18n/locales'
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const cloudProxyDescription =
  "Off sends own-key model and MCP requests directly from this device. On routes them through {appName}'s backend. Local (loopback) models always connect directly."

/** Group and item labels of the settings sidebar (`src/layout/sidebar/settings-sidebar.tsx`). */
const settingsSidebarLabels = [
  'Agents',
  'All agents',
  'What agents use',
  'Skills',
  'Memory',
  'Connections',
  'Models',
  'Search',
  'Voice',
  'Settings',
  'Preferences',
  'Devices',
]

/** Live (non-obsolete) translations of a locale's shipped catalog, keyed by English source. */
const loadTranslations = async (locale: string): Promise<Map<string | undefined, string | undefined>> => {
  const filename = path.join(import.meta.dir, locale, 'messages.po')
  const catalog = await formatter().parse(readFileSync(filename, 'utf8'), { locale, sourceLocale, filename })
  return new Map(
    Object.values(catalog ?? {})
      .filter((entry) => !entry.obsolete)
      .map((entry) => [entry.message, entry.translation]),
  )
}

describe('translated catalogs', () => {
  // Lingui falls back to the English source for an empty translation, so a
  // missing entry leaves one English paragraph in an otherwise translated page.
  for (const locale of negotiableLocales.filter((locale) => locale !== sourceLocale)) {
    it(`translates the preferences page's Network and Localization copy in ${locale}`, async () => {
      const translations = await loadTranslations(locale)

      expect(translations.get(cloudProxyDescription)).toContain('{appName}')
      expect(translations.get('City or region')).toMatch(/\S/)
    })

    it(`translates every settings sidebar label in ${locale}`, async () => {
      const translations = await loadTranslations(locale)
      const untranslated = settingsSidebarLabels.filter((label) => !translations.get(label)?.trim())

      expect(untranslated).toEqual([])
    })
  }
})
