/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ThemeModeToggleGroup } from '@/components/theme-toggle-group'

/** Which mode's values a section shows: colors and shadows are set per mode. */
export const EditingModeToggle = ({
  value,
  onValueChange,
}: {
  value?: 'light' | 'dark'
  onValueChange?: (mode: 'light' | 'dark') => void
}) => {
  const { t } = useLingui()
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="text-sm font-medium" aria-hidden>
        <Trans>Editing</Trans>
      </span>
      <ThemeModeToggleGroup
        aria-label={t`Editing mode`}
        modes={['light', 'dark']}
        value={value}
        defaultValue={value ? undefined : 'light'}
        onValueChange={(mode) => {
          if (mode !== 'system') {
            onValueChange?.(mode)
          }
        }}
      />
    </div>
  )
}
