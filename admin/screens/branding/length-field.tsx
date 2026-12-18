/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { ChevronDown, ChevronUp } from 'lucide-react'
import type { ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { cn } from '@/lib/utils'
import { describedBy, FormField } from '../../components/form-field'
import type { LengthSpec, LengthUnit } from './branding-fields'

type LengthFieldProps = LengthSpec & {
  id: string
  label: string
  /** The number, without its unit. */
  value?: string
  unit?: LengthUnit
  placeholder?: string
  error?: string
  onChange?: (value: string) => void
  onUnitChange?: (unit: LengthUnit) => void
  onStep?: (direction: 1 | -1) => void
  /** A sample beside the control, such as the radius corner. */
  adornment?: ReactNode
}

const stepButtonClass =
  'flex h-1/2 w-6 cursor-pointer items-center justify-center text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:bg-accent focus-visible:text-foreground'

/**
 * A CSS length: a decimal text field (not `type="number"`, whose parsing follows the browser locale and
 * whose value changes on scroll), its unit, and a stepper.
 */
export const LengthField = ({
  id,
  label,
  value,
  unit,
  units,
  placeholder,
  error,
  onChange,
  onUnitChange,
  onStep,
  adornment,
}: LengthFieldProps) => {
  const { t } = useLingui()
  const [firstUnit] = units

  return (
    <FormField id={id} label={label} error={error}>
      <div className="flex items-center gap-3">
        <div
          className={cn(
            'flex h-[var(--touch-height-default)] min-w-0 flex-1 items-center overflow-hidden rounded-lg border border-border focus-within:border-border-strong dark:bg-input',
            error && 'border-destructive focus-within:border-destructive',
          )}
        >
          <input
            id={id}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={value ?? ''}
            placeholder={placeholder}
            aria-invalid={error ? 'true' : undefined}
            aria-describedby={describedBy(id, { error })}
            onChange={(event) => onChange?.(event.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent px-3 text-[length:var(--font-size-body)] tabular-nums outline-none placeholder:text-muted-foreground"
          />
          {units.length > 1 ? (
            <Select value={unit} defaultValue={unit ? undefined : firstUnit} onValueChange={onUnitChange}>
              <SelectTrigger
                size="sm"
                aria-label={t`Unit for ${label}`}
                className="h-7 gap-1 border-0 bg-transparent px-2 text-sm text-muted-foreground shadow-none hover:text-foreground dark:bg-transparent"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                {units.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <span className="px-2 text-sm text-muted-foreground">{firstUnit}</span>
          )}
          <div className="flex h-full flex-col border-l border-border">
            <button
              type="button"
              aria-label={t`Increase ${label}`}
              onClick={() => onStep?.(1)}
              className={stepButtonClass}
            >
              <ChevronUp className="size-3.5" />
            </button>
            <button
              type="button"
              aria-label={t`Decrease ${label}`}
              onClick={() => onStep?.(-1)}
              className={cn(stepButtonClass, 'border-t border-border')}
            >
              <ChevronDown className="size-3.5" />
            </button>
          </div>
        </div>
        {adornment}
      </div>
    </FormField>
  )
}
