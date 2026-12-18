/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { createContext, useContext, useRef, useState, type ChangeEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Filter } from 'lucide-react'
import { Button, mutedIconButtonClass } from './button'
import { useMobileForegroundPortalTarget } from './mobile-foreground-portal'
import { mobileHeaderControlFillClass } from './modal-styles'
import { SearchInput, type SearchInputProps } from './search-input'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

type PageSearchContextValue = {
  open: boolean
  toggle: () => void
  inputRef: RefObject<HTMLInputElement | null>
  searchValue: string
  setSearchValue: (value: string) => void
}

const PageSearchContext = createContext<PageSearchContextValue | null>(null)

const usePageSearchContext = () => {
  const ctx = useContext(PageSearchContext)
  if (!ctx) {
    throw new Error('PageSearch sub-components must be used within <PageSearch>')
  }
  return ctx
}

type PageSearchProps = {
  onSearch: (value: string) => void
  /** A search the page starts with, e.g. one read from the URL; the input opens holding it. */
  defaultValue?: string
  children: ReactNode
}

/**
 * Compound component for page-level search.
 * Provides a togglable search button and collapsible search input.
 *
 * Usage:
 *   <PageSearch onSearch={handleSearch}>
 *     <PageSearch.Button />
 *     <PageSearch.Input placeholder="Search…" />
 *   </PageSearch>
 */
export const PageSearch = ({ onSearch, defaultValue = '', children }: PageSearchProps) => {
  const [open, setOpen] = useState(defaultValue !== '')
  const [searchValue, setSearchValue] = useState(defaultValue)
  const inputRef = useRef<HTMLInputElement>(null)

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next) {
      // Focus synchronously inside the tap's event handler — the input is
      // already in the DOM (just collapsed), and staying within the user
      // gesture is what lets the mobile keyboard open immediately.
      inputRef.current?.focus()
    } else {
      setSearchValue('')
      onSearch('')
    }
  }

  return (
    <PageSearchContext value={{ open, toggle, inputRef, searchValue, setSearchValue }}>
      {/* One flex child for header and field, so a collapsed field adds no gap to the page's rhythm. */}
      <div className="flex flex-col">{children}</div>
    </PageSearchContext>
  )
}

const PageSearchButton = () => {
  const { t } = useLingui()
  const { open, toggle } = usePageSearchContext()
  const { isMobile } = useIsMobile()
  const portalTarget = useMobileForegroundPortalTarget()

  if (isMobile) {
    if (!portalTarget) {
      return null
    }

    // Mobile: a top-right circular header control, matching the sidebar
    // toggle / modal close family and moving with the foreground shell.
    return createPortal(
      <Button
        variant="ghost"
        size="icon"
        aria-label={t`Search`}
        className={cn(
          mutedIconButtonClass,
          mobileHeaderControlFillClass,
          'fixed right-2 z-30',
          open && 'bg-muted text-foreground',
        )}
        style={{ top: 'var(--header-control-top)' }}
        onClick={toggle}
      >
        <Filter />
      </Button>,
      portalTarget,
    )
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t`Search`}
      className={cn('rounded-lg hover:bg-accent', open && 'bg-accent')}
      onClick={toggle}
    >
      <Filter className="h-4 w-4" />
    </Button>
  )
}

type PageSearchInputProps = Omit<SearchInputProps, 'onChange' | 'value' | 'debouncedOnChange' | 'delay'> & {
  onSearch: (value: string) => void
  wrapperClassName?: string
}

const PageSearchInput = ({
  onSearch,
  placeholder,
  wrapperClassName,
  className,
  ...searchInputProps
}: PageSearchInputProps) => {
  const { open, inputRef, searchValue, setSearchValue } = usePageSearchContext()

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    setSearchValue(event.target.value)
    onSearch(event.target.value)
  }

  return (
    <div
      aria-hidden={!open}
      className={cn(
        'transition-all duration-300 ease-in-out flex-shrink-0',
        open ? 'max-h-20 pt-3 opacity-100' : 'max-h-0 pt-0 opacity-0 overflow-hidden',
        wrapperClassName,
      )}
    >
      <SearchInput
        ref={inputRef}
        tabIndex={open ? undefined : -1}
        inputSize="lg"
        showIcon
        className={cn('rounded-xl bg-card', className)}
        placeholder={placeholder}
        value={searchValue}
        onChange={handleChange}
        {...searchInputProps}
      />
    </div>
  )
}

PageSearch.Button = PageSearchButton
PageSearch.Input = PageSearchInput
