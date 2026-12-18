/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDebouncedCallback } from '@/hooks/use-debounce'
import { cn } from '@/lib/utils'
import { useLingui } from '@lingui/react/macro'
import { Search, X } from 'lucide-react'
import { forwardRef, useImperativeHandle, useRef, useState, type ChangeEvent } from 'react'
import { Input, type InputProps } from './input'

export type SearchInputProps = InputProps & {
  containerClassName?: string
  debouncedOnChange?: (value: string) => void
  delay?: number
  showIcon?: boolean
}

export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  (
    {
      className,
      containerClassName,
      debouncedOnChange,
      delay = 50,
      showIcon = false,
      value,
      onChange,
      defaultValue,
      ...props
    },
    ref,
  ) => {
    const { t } = useLingui()
    // Our own handle on the input, so Clear works whether or not the caller passes a ref.
    const inputRef = useRef<HTMLInputElement>(null)
    useImperativeHandle(ref, () => inputRef.current as HTMLInputElement)
    const [internalValue, setInternalValue] = useState(defaultValue?.toString() || '')
    const isControlled = value !== undefined
    const displayValue = isControlled ? value : internalValue

    const debouncedCallback = useDebouncedCallback((value: string) => {
      debouncedOnChange?.(value)
    }, delay)

    const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
      const newValue = event.target.value
      if (!isControlled) {
        setInternalValue(newValue)
      }
      onChange?.(event)
      if (debouncedOnChange) {
        debouncedCallback(newValue)
      }
    }

    const handleClear = () => {
      if (!isControlled) {
        setInternalValue('')
      }
      const input = inputRef.current
      if (onChange && input) {
        input.value = ''
        const event = new Event('change', { bubbles: true }) as unknown as ChangeEvent<HTMLInputElement>
        Object.defineProperty(event, 'target', { value: input, enumerable: true })
        onChange(event)
      }
      debouncedOnChange?.('')
      input?.focus()
    }

    const hasValue = displayValue && displayValue.toString().length > 0

    return (
      <div className={cn('relative', containerClassName)}>
        {showIcon && <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />}
        <Input
          ref={inputRef}
          value={displayValue}
          className={cn(showIcon ? 'pl-9' : '', hasValue ? 'pr-9' : '', className)}
          onChange={handleChange}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck="false"
          data-1p-ignore
          data-lpignore="true"
          {...props}
        />
        {hasValue && (
          <button
            type="button"
            onClick={handleClear}
            className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground/80 hover:text-foreground transition-colors focus:outline-none cursor-pointer"
            aria-label={t`Clear search`}
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
    )
  },
)
