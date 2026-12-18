/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useId, type ReactNode } from 'react'
import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { IconTile } from '@/components/settings/icon-tile'
import { Radio } from '@/components/ui/radio'
import {
  settingsRowBoxClass,
  settingsRowDescriptionClass,
  settingsRowTitleClass,
} from '@/components/settings/settings-list'

type MemoryProviderOptionProps = {
  id: string
  name: string
  subtitle: string
  icon: ReactNode
  selected: boolean
  disabled: boolean
  onSelect: (id: string) => void
  onManage?: () => void
}

export const MemoryProviderOption = ({
  id,
  name,
  subtitle,
  icon,
  selected,
  disabled,
  onSelect,
  onManage,
}: MemoryProviderOptionProps) => {
  const { t } = useLingui()
  const radioId = useId()
  // The radio trails the row, the app's convention (see Search). The row body and the radio's lane both
  // label it, so the whole row selects; Manage sits between them.
  return (
    <div className="flex items-stretch">
      <label
        htmlFor={radioId}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3',
          disabled ? 'cursor-default' : 'cursor-pointer',
          settingsRowBoxClass,
        )}
      >
        <IconTile>{icon}</IconTile>
        <span className="min-w-0">
          <span className={cn('block truncate', settingsRowTitleClass)}>{name}</span>
          <span className={cn('block', settingsRowDescriptionClass)}>{subtitle}</span>
        </span>
      </label>
      {onManage && (
        <div className="flex items-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t`Manage ${name}`}
            onClick={onManage}
            disabled={disabled}
          >
            <Trans>Manage</Trans>
          </Button>
        </div>
      )}
      <label className={cn('flex items-center pr-5 pl-4', disabled ? 'cursor-default' : 'cursor-pointer')}>
        <Radio
          id={radioId}
          name="memory-provider"
          value={id}
          checked={selected}
          disabled={disabled}
          onChange={() => onSelect(id)}
          aria-label={name}
        />
      </label>
    </div>
  )
}
