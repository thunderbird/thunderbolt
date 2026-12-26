/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { isTheme, themeIcons } from '@/components/theme-icons'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { type Theme, useTheme } from '@/lib/theme-provider'
import { trackEvent } from '@/lib/posthog'

const themeOptions = [
  { value: 'light', ariaLabel: msg`Light mode`, Icon: themeIcons.light, label: msg`Light` },
  { value: 'dark', ariaLabel: msg`Dark mode`, Icon: themeIcons.dark, label: msg`Dark` },
  { value: 'system', ariaLabel: msg`System theme`, Icon: themeIcons.system, label: msg`System` },
] as const

type ThemeModeToggleGroupProps = {
  value?: Theme
  defaultValue?: Theme
  onValueChange?: (value: Theme) => void
  /** The modes offered, in display order. */
  modes?: readonly Theme[]
  'aria-label'?: string
}

/** A Light / Dark / System segmented picker that holds no theme of its own. */
export const ThemeModeToggleGroup = ({
  value,
  defaultValue,
  onValueChange,
  modes = ['light', 'dark', 'system'],
  'aria-label': ariaLabel,
}: ThemeModeToggleGroupProps) => {
  const { i18n } = useLingui()

  return (
    <ToggleGroup
      type="single"
      variant="outline"
      value={value}
      defaultValue={defaultValue}
      aria-label={ariaLabel}
      onValueChange={(next) => {
        // Radix reports '' when the active item is clicked again — ignore it.
        if (isTheme(next)) {
          onValueChange?.(next)
        }
      }}
      className="justify-start rounded-lg"
    >
      {themeOptions
        .filter((option) => modes.includes(option.value))
        .map(({ value: mode, ariaLabel: itemLabel, Icon, label }) => (
          <ToggleGroupItem
            key={mode}
            value={mode}
            aria-label={i18n._(itemLabel)}
            className="gap-2 px-4 cursor-pointer first:rounded-l-lg last:rounded-r-lg"
          >
            <Icon className="h-4 w-4" />
            {i18n._(label)}
          </ToggleGroupItem>
        ))}
    </ToggleGroup>
  )
}

/** Three-way Light / Dark / System theme picker for the Preferences page. */
export const ThemeToggleGroup = () => {
  const { theme, setTheme } = useTheme()

  return (
    <ThemeModeToggleGroup
      value={theme}
      onValueChange={(value) => {
        setTheme(value)
        trackEvent('settings_theme_set', { theme: value })
      }}
    />
  )
}
