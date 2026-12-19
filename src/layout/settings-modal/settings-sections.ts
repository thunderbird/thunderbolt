/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n, MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import {
  AudioLines,
  Brain,
  Cpu,
  Globe,
  MessagesSquare,
  Plug,
  SlidersHorizontal,
  Smartphone,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

export type SettingsSection = {
  path: string
  label: MessageDescriptor
  icon: LucideIcon
  /** Comma-separated words the Settings search also matches, translated like any other copy. */
  keywords: MessageDescriptor
  /** Match sub-routes too (e.g. /settings/models/:id). Default: exact match. */
  matchPrefix?: boolean
}

/** `id` carries the React key, since the label is a descriptor rather than a string. */
export type SettingsSectionGroup = { id: string; label: MessageDescriptor; sections: SettingsSection[] }

export const settingsHomePath = '/settings/preferences'

/** The cloud sync switch's anchor in Preferences; arriving with it scrolls to the switch and focuses it. */
export const cloudSyncAnchor = 'cloud-sync'
export const cloudSyncSettingsPath = `${settingsHomePath}#${cloudSyncAnchor}`
export const voiceSettingsPath = '/settings/voice'

/**
 * The Settings modal's navigation. "You" holds what is about the person and their devices;
 * "What agents use" holds the resources the built-in agent draws on. Agents and Skills are not
 * here: they are destinations in the main sidebar.
 */
export const settingsSectionGroups: SettingsSectionGroup[] = [
  {
    id: 'you',
    label: msg`You`,
    sections: [
      {
        path: settingsHomePath,
        label: msg`Preferences`,
        icon: SlidersHorizontal,
        keywords: msg`theme, appearance, language, units, time, distance, temperature, currency, location, recovery, passkeys, export, import, delete account, privacy, network`,
      },
      {
        path: '/settings/devices',
        label: msg`Devices`,
        icon: Smartphone,
        keywords: msg`sync, devices, approve, revoke, encryption`,
      },
    ],
  },
  {
    id: 'what-agents-use',
    label: msg`What agents use`,
    sections: [
      {
        path: '/settings/models',
        label: msg`Models`,
        icon: Cpu,
        keywords: msg`model, provider, api key, default`,
        matchPrefix: true,
      },
      {
        path: '/settings/connections',
        label: msg`Connections`,
        icon: Plug,
        keywords: msg`integrations, mcp, servers, google, microsoft, tools`,
      },
      {
        path: '/settings/memory',
        label: msg`Memory`,
        icon: Brain,
        keywords: msg`remember, facts, notes`,
        matchPrefix: true,
      },
      { path: '/settings/search', label: msg`Search`, icon: Globe, keywords: msg`web search, browse, provider` },
      { path: voiceSettingsPath, label: msg`Voice`, icon: AudioLines, keywords: msg`speech, dictation, audio` },
    ],
  },
]

/**
 * Developer tools, shown in dev builds only (the modal filters this group out otherwise, and the routes
 * themselves exist only under `import.meta.env.DEV`).
 */
export const devSettingsSectionGroup: SettingsSectionGroup = {
  id: 'dev',
  label: msg`Developer`,
  sections: [
    {
      path: '/settings/dev-settings',
      label: msg`Dev Settings`,
      icon: Wrench,
      keywords: msg`debug, developer, flags`,
    },
    {
      path: '/settings/message-simulator',
      label: msg`Message Simulator`,
      icon: MessagesSquare,
      keywords: msg`debug, developer, sse, stream`,
    },
  ],
}

/** True for `/settings` and every `/settings/*` path — the URLs the Settings modal owns. */
export const isSettingsPath = (pathname: string) => pathname === '/settings' || pathname.startsWith('/settings/')

/** Whether a section is the one the current settings path shows. */
export const isSectionActive = ({ path, matchPrefix }: SettingsSection, pathname: string) =>
  matchPrefix ? pathname.startsWith(path) : pathname === path

/**
 * The groups whose sections match a search query, by label or keywords, case-insensitively.
 * Empty groups are dropped; a blank query returns the groups unchanged.
 */
export const filterSettingsSections = (
  groups: SettingsSectionGroup[],
  query: string,
  i18n: I18n,
): SettingsSectionGroup[] => {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) {
    return groups
  }
  const matches = (section: SettingsSection) =>
    `${i18n._(section.label)}, ${i18n._(section.keywords)}`.toLocaleLowerCase().includes(needle)
  return groups
    .map((group) => ({ ...group, sections: group.sections.filter(matches) }))
    .filter((group) => group.sections.length > 0)
}
