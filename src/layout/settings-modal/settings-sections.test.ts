/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import { filterSettingsSections, isSectionActive, isSettingsPath, settingsSectionGroups } from './settings-sections'

const sectionPaths = (groups: typeof settingsSectionGroups) =>
  groups.flatMap((group) => group.sections.map((section) => section.path))

describe('isSettingsPath', () => {
  it.each(['/settings', '/settings/', '/settings/models', '/settings/models/abc'])('owns %s', (path) => {
    expect(isSettingsPath(path)).toBe(true)
  })

  it.each(['/', '/chats/new', '/settingsx', '/agents', '/admin/members'])('leaves %s to the app', (path) => {
    expect(isSettingsPath(path)).toBe(false)
  })
})

describe('isSectionActive', () => {
  const models = settingsSectionGroups[1].sections[0]
  const devices = settingsSectionGroups[0].sections[1]

  it('matches sub-routes only for prefix sections', () => {
    expect(isSectionActive(models, '/settings/models/abc')).toBe(true)
    expect(isSectionActive(devices, '/settings/devices/abc')).toBe(false)
    expect(isSectionActive(devices, '/settings/devices')).toBe(true)
  })
})

describe('filterSettingsSections', () => {
  it('returns every group for a blank query', () => {
    expect(filterSettingsSections(settingsSectionGroups, '   ', i18n)).toBe(settingsSectionGroups)
  })

  it('matches a section label case-insensitively', () => {
    expect(sectionPaths(filterSettingsSections(settingsSectionGroups, 'MODELS', i18n))).toEqual(['/settings/models'])
  })

  it('matches keywords, not only labels', () => {
    expect(sectionPaths(filterSettingsSections(settingsSectionGroups, 'sync', i18n))).toEqual(['/settings/devices'])
  })

  it('drops groups left empty', () => {
    const groups = filterSettingsSections(settingsSectionGroups, 'memory', i18n)
    expect(groups.map((group) => group.id)).toEqual(['what-agents-use'])
  })

  it('returns no groups when nothing matches', () => {
    expect(filterSettingsSections(settingsSectionGroups, 'zzz-nothing', i18n)).toEqual([])
  })
})
