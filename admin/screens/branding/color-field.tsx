/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { X } from 'lucide-react'
import { describedBy } from '../../components/form-field'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { formatColor, parseColor } from './color-format'
import { ColorPickerPanel } from './color-picker-panel'

type ColorFieldProps = {
  id: string
  label: string
  /** The `BRANDING` key, shown beside the label so a theme file maps onto the form. */
  token: string
  value?: string
  /** What the color falls back to while unset, such as "Default" or "From background". */
  placeholder: string
  onChange?: (value: string) => void
  onClear?: () => void
  error?: string
}

const checkerboard =
  'bg-[conic-gradient(var(--color-muted)_25%,var(--color-background)_0_50%,var(--color-muted)_0_75%,var(--color-background)_0)] bg-[length:8px_8px]'

const hatched =
  'bg-[repeating-linear-gradient(135deg,var(--color-border-strong)_0_1px,transparent_1px_5px)] bg-background'

/** A color token: a swatch that opens a picker, the CSS value as text, and a reset once it is set. */
export const ColorField = ({ id, label, token, value, placeholder, onChange, onClear, error }: ColorFieldProps) => {
  const { t } = useLingui()
  const isSet = !!value
  const parsedColor = parseColor(value)

  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        <label htmlFor={id} className="truncate text-base text-foreground">
          {label}
        </label>
        <span className="shrink-0 font-mono text-[length:var(--font-size-xs)] text-muted-foreground">{token}</span>
      </div>
      <div
        className={cn(
          'flex h-[var(--touch-height-default)] items-center gap-2 rounded-lg border border-border pl-1.5 pr-1 focus-within:border-border-strong dark:bg-input',
          error && 'border-destructive focus-within:border-destructive',
        )}
      >
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={t`Pick a color for ${label}`}
              className={cn(
                'relative size-7 shrink-0 cursor-pointer overflow-hidden rounded-md ring-1 ring-inset ring-border-strong/60 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                isSet ? checkerboard : hatched,
              )}
            >
              {parsedColor && (
                <span
                  aria-hidden
                  className="absolute inset-0"
                  style={{ background: formatColor(parsedColor, 'hex') }}
                />
              )}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto p-3">
            <ColorPickerPanel value={value} onChange={onChange} />
          </PopoverContent>
        </Popover>
        <input
          id={id}
          type="text"
          spellCheck={false}
          autoComplete="off"
          value={value ?? ''}
          placeholder={placeholder}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={describedBy(id, { error })}
          onChange={(event) => onChange?.(event.target.value)}
          className="min-w-0 flex-1 bg-transparent font-mono text-sm outline-none placeholder:font-sans placeholder:text-muted-foreground"
        />
        {isSet && (
          <button
            type="button"
            aria-label={t`Reset ${label}`}
            onClick={onClear}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-[var(--icon-size-sm)]" />
          </button>
        )}
      </div>
      {error && (
        <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
