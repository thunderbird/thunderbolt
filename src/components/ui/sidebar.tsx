/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Slot } from '@radix-ui/react-slot'
import { type VariantProps, cva } from 'class-variance-authority'
import { PanelLeft } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useHaptics } from '@/hooks/use-haptics'
import { useIsMobile } from '@/hooks/use-mobile'
import { useSidebarResize } from '@/hooks/use-sidebar-resize'
import { mergeButtonRefs } from '@/lib/merge-button-refs'
import { isMacDesktop } from '@/lib/platform'
import { cn } from '@/lib/utils'
import {
  type ComponentProps,
  createContext,
  type CSSProperties,
  type ElementRef,
  forwardRef,
  type MouseEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

// Below this width the desktop layout has no room for the expanded sidebar:
// the sidebar is pinned to the collapsed icon rail and the toggle buttons
// hide. Only reachable in the Tauri desktop app (force-desktop layout with a
// 600px min window width) — on web, widths below 768px use the mobile drawer.
const forceCollapseBreakpoint = 700
const forceCollapseMql = () => window.matchMedia(`(max-width: ${forceCollapseBreakpoint - 1}px)`)
const subscribeForceCollapse = (callback: () => void) => {
  const mediaQuery = forceCollapseMql()
  mediaQuery.addEventListener('change', callback)
  return () => mediaQuery.removeEventListener('change', callback)
}
const getForceCollapseSnapshot = () => forceCollapseMql().matches

const sidebarCookieName = 'sidebar_state'
const sidebarCookieMaxAge = 60 * 60 * 24 * 7
const sidebarWidth = '16rem'
const sidebarWidthIcon = '3rem'
const sidebarKeyboardShortcut = 'b'

//* new constants for sidebar resizing
const minSidebarWidth = '14rem'
const maxSidebarWidth = '22rem'

// The macOS app's sidebar header also holds the space for the traffic lights,
// so its row (traffic lights, collapse toggle, Search, and the Chats/Settings/
// Admin toggle) needs ~276px. Default and minimum widths there are raised so
// the toggle never overflows the sidebar.
const macDesktopSidebarWidth = '18rem'
const macDesktopMinSidebarWidth = '17.5rem'

type SidebarContextProps = {
  state: 'expanded' | 'collapsed'
  open: boolean
  setOpen: (open: boolean) => void
  openMobile: boolean
  setOpenMobile: (open: boolean) => void
  /** Closes the mobile drawer and resolves once that request completes or is
   *  cancelled (immediately when it isn't open). */
  closeMobileSidebar: () => Promise<void>
  /** Internal: resolves callers when a mobile close completes or is cancelled. */
  notifyMobileSidebarCloseSettled: () => void
  isMobile: boolean
  /** True when the window is too narrow for the expanded sidebar (< 700px in
   *  the desktop layout): the sidebar is pinned collapsed and toggles hide. */
  forceCollapsed: boolean
  toggleSidebar: () => void
  //* new properties for sidebar resizing
  width: string
  setWidth: (width: string) => void
  //* new properties for tracking is dragging rail
  isDraggingRail: boolean
  setIsDraggingRail: (isDraggingRail: boolean) => void
}

const SidebarContext = createContext<SidebarContextProps | null>(null)

const useSidebar = () => {
  const context = useContext(SidebarContext)
  if (!context) {
    throw new Error('useSidebar must be used within a SidebarProvider.')
  }

  return context
}

const SidebarProvider = forwardRef<
  HTMLDivElement,
  ComponentProps<'div'> & {
    defaultOpen?: boolean
    open?: boolean
    onOpenChange?: (open: boolean) => void
    //* new prop for default width
    defaultWidth?: string
  }
>(
  (
    {
      defaultOpen = true,
      open: openProp,
      onOpenChange: setOpenProp,
      className,
      style,
      children,
      defaultWidth = isMacDesktop() ? macDesktopSidebarWidth : sidebarWidth,
      ...props
    },
    ref,
  ) => {
    const { isMobile } = useIsMobile()
    //* new state for sidebar width
    const [width, setWidth] = useState(defaultWidth)
    const [openMobile, setOpenMobile] = useState(false)
    //* new state for tracking is dragging rail
    const [isDraggingRail, setIsDraggingRail] = useState(false)

    const isNarrow = useSyncExternalStore(subscribeForceCollapse, getForceCollapseSnapshot)
    const forceCollapsed = isNarrow && !isMobile

    // This is the internal state of the sidebar.
    // We use openProp and setOpenProp for control from outside the component.
    // The stored preference survives a forced collapse, so widening the
    // window past the threshold restores the previous state.
    const [_open, _setOpen] = useState(defaultOpen)
    const open = !forceCollapsed && (openProp ?? _open)
    const setOpen = useCallback(
      (value: boolean | ((value: boolean) => boolean)) => {
        const openState = typeof value === 'function' ? value(open) : value
        if (setOpenProp) {
          setOpenProp(openState)
        } else {
          _setOpen(openState)
        }

        // This sets the cookie to keep the sidebar state.
        document.cookie = `${sidebarCookieName}=${openState}; path=/; max-age=${sidebarCookieMaxAge}`
      },
      [setOpenProp, open],
    )

    const { triggerImpact } = useHaptics()

    // Resolvers awaiting the mobile drawer's close lifecycle.
    const mobileCloseResolversRef = useRef<Array<() => void>>([])

    const notifyMobileSidebarCloseSettled = useCallback(() => {
      const resolvers = mobileCloseResolversRef.current
      mobileCloseResolversRef.current = []
      resolvers.forEach((resolve) => resolve())
    }, [])

    // Read through a ref so `closeMobileSidebar` keeps one identity while the drawer
    // opens and closes: an effect can list it as a dependency without restarting
    // mid-close, and no caller can hold a copy that still sees the drawer closed.
    const openMobileRef = useRef(openMobile)
    openMobileRef.current = openMobile

    const closeMobileSidebar = useCallback((): Promise<void> => {
      if (!isMobile || !openMobileRef.current) {
        return Promise.resolve()
      }

      return new Promise((resolve) => {
        mobileCloseResolversRef.current.push(resolve)
        setOpenMobile(false)
      })
    }, [isMobile])

    // Helper to toggle the sidebar. No-op while the collapse is forced so the
    // keyboard shortcut can't expand a sidebar the window can't fit.
    const toggleSidebar = useCallback(() => {
      if (isMobile) {
        triggerImpact('light')
        setOpenMobile((open) => !open)
      } else if (!forceCollapsed) {
        setOpen((open) => !open)
      }
    }, [isMobile, forceCollapsed, setOpen, triggerImpact])

    // Adds a keyboard shortcut to toggle the sidebar.
    useEffect(() => {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key.toLowerCase() === sidebarKeyboardShortcut && (event.metaKey || event.ctrlKey)) {
          event.preventDefault()
          toggleSidebar()
        }
      }

      window.addEventListener('keydown', handleKeyDown)
      return () => window.removeEventListener('keydown', handleKeyDown)
    }, [toggleSidebar])

    // We add a state so that we can do data-state="expanded" or "collapsed".
    // This makes it easier to style the sidebar with Tailwind classes.
    const state = open ? 'expanded' : 'collapsed'

    const contextValue = useMemo<SidebarContextProps>(
      () => ({
        state,
        open,
        setOpen,
        isMobile,
        openMobile,
        setOpenMobile,
        closeMobileSidebar,
        notifyMobileSidebarCloseSettled,
        forceCollapsed,
        toggleSidebar,
        //* new context for sidebar resizing
        width,
        setWidth,
        //* new context for tracking is dragging rail
        isDraggingRail,
        setIsDraggingRail,
      }),
      [
        state,
        open,
        setOpen,
        isMobile,
        openMobile,
        //* remove setOpenMobile from dependencies because setOpenMobile are state setters created by useState
        // setOpenMobile,
        closeMobileSidebar,
        notifyMobileSidebarCloseSettled,
        forceCollapsed,
        toggleSidebar,
        //* add width to dependencies
        width,
        //* add isDraggingRail to dependencies
        isDraggingRail,
      ],
    )

    return (
      <SidebarContext.Provider value={contextValue}>
        <TooltipProvider delayDuration={0}>
          <div
            style={
              {
                // * update '--sidebar-width' to use the new width state
                '--sidebar-width': width,
                '--sidebar-width-icon': sidebarWidthIcon,
                ...style,
              } as CSSProperties
            }
            className={cn(
              'group/sidebar-wrapper flex min-h-full w-full has-data-[variant=inset]:bg-sidebar',
              className,
            )}
            ref={ref}
            {...props}
          >
            {children}
          </div>
        </TooltipProvider>
      </SidebarContext.Provider>
    )
  },
)
SidebarProvider.displayName = 'SidebarProvider'

const Sidebar = forwardRef<
  HTMLDivElement,
  ComponentProps<'div'> & {
    side?: 'left' | 'right'
    variant?: 'sidebar' | 'floating' | 'inset'
    collapsible?: 'offcanvas' | 'icon' | 'none'
  }
>(({ side = 'left', variant = 'sidebar', collapsible = 'offcanvas', className, children, ...props }, ref) => {
  const {
    isMobile,
    state,
    //* new property for tracking is dragging rail
    isDraggingRail,
  } = useSidebar()

  if (collapsible === 'none') {
    return (
      <div
        className={cn(
          'flex h-full w-(--sidebar-width) flex-col bg-sidebar/80 text-sidebar-foreground backdrop-blur-lg',
          className,
        )}
        ref={ref}
        {...props}
      >
        {children}
      </div>
    )
  }

  if (isMobile) {
    return (
      <div
        ref={ref}
        className={cn('flex h-full w-full flex-col', className)}
        data-sidebar="sidebar"
        data-slot="sidebar-content"
        data-mobile="true"
        {...props}
      >
        {children}
      </div>
    )
  }

  return (
    <div
      ref={ref}
      className="group peer hidden md:block text-sidebar-foreground"
      data-state={state}
      data-collapsible={state === 'collapsed' ? collapsible : ''}
      data-variant={variant}
      data-side={side}
      //* add data-dragging attribute
      data-dragging={isDraggingRail}
    >
      {/* This is what handles the sidebar gap on desktop */}
      <div
        className={cn(
          'duration-150 relative h-svh w-(--sidebar-width) bg-transparent transition-[width] ease-linear',
          'group-data-[collapsible=offcanvas]:w-0',
          'group-data-[side=right]:rotate-180',
          variant === 'floating' || variant === 'inset'
            ? 'group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4)))]'
            : 'group-data-[collapsible=icon]:w-(--sidebar-width-icon)',
          //* set duration to 0 for all elements when dragging
          'group-data-[dragging=true]:duration-0! group-data-[dragging=true]_*:!duration-0',
        )}
      />
      <div
        className={cn(
          'duration-150 fixed inset-y-0 z-10 hidden h-svh w-(--sidebar-width) transition-[left,right,width] ease-linear md:flex',
          side === 'left'
            ? 'left-0 group-data-[collapsible=offcanvas]:left-[calc(var(--sidebar-width)*-1)]'
            : 'right-0 group-data-[collapsible=offcanvas]:right-[calc(var(--sidebar-width)*-1)]',
          // Adjust the padding for floating and inset variants.
          variant === 'floating' || variant === 'inset'
            ? 'p-2 group-data-[collapsible=icon]:w-[calc(var(--sidebar-width-icon)+(--spacing(4))+2px)]'
            : 'group-data-[collapsible=icon]:w-(--sidebar-width-icon)',
          //* set duration to 0 for all elements when dragging
          'group-data-[dragging=true]:duration-0! group-data-[dragging=true]_*:!duration-0',
          className,
        )}
        {...props}
      >
        <div
          data-sidebar="sidebar"
          className="flex h-full w-full flex-col bg-sidebar/80 backdrop-blur-lg group-data-[variant=floating]:rounded-lg group-data-[variant=floating]:border group-data-[variant=floating]:border-sidebar-border group-data-[variant=floating]:shadow-sm"
        >
          {children}
        </div>
      </div>
    </div>
  )
})
Sidebar.displayName = 'Sidebar'

const SidebarTrigger = forwardRef<ElementRef<typeof Button>, ComponentProps<typeof Button>>(
  ({ className, onClick, ...props }, ref) => {
    const { toggleSidebar } = useSidebar()

    return (
      <Button
        ref={ref}
        data-sidebar="trigger"
        variant="ghost"
        size="icon"
        className={cn('h-7 w-7', className)}
        onClick={(event) => {
          onClick?.(event)
          toggleSidebar()
        }}
        {...props}
      >
        <PanelLeft />
        <span className="sr-only">
          <Trans>Toggle Sidebar</Trans>
        </span>
      </Button>
    )
  },
)
SidebarTrigger.displayName = 'SidebarTrigger'

const SidebarRail = forwardRef<
  HTMLButtonElement,
  ComponentProps<'button'> & {
    //* new prop for enabling drag
    enableDrag?: boolean
    direction?: 'left' | 'right'
    maxResizeWidth?: string
  }
>(({ className, enableDrag = true, direction = 'right', maxResizeWidth = maxSidebarWidth, ...props }, ref) => {
  const { t } = useLingui()
  const { toggleSidebar, setWidth, state, width, setIsDraggingRail } = useSidebar()

  const { dragRef, handleMouseDown } = useSidebarResize({
    direction,
    enableDrag,
    onResize: setWidth,
    onToggle: toggleSidebar,
    currentWidth: width,
    isCollapsed: state === 'collapsed',
    minResizeWidth: isMacDesktop() ? macDesktopMinSidebarWidth : minSidebarWidth,
    maxResizeWidth,
    setIsDraggingRail,
    widthCookieName: 'sidebar:width',
    widthCookieMaxAge: 60 * 60 * 24 * 7, // 1 week
  })

  //* Merge external ref with our dragRef
  const combinedRef = useMemo(() => mergeButtonRefs([ref, dragRef]), [ref, dragRef])

  return (
    <button
      //* updated ref to use combinedRef
      ref={combinedRef}
      data-sidebar="rail"
      aria-label={t`Toggle Sidebar`}
      tabIndex={-1}
      // onClick={toggleSidebar}
      //* replace onClick with onMouseDown
      // @ts-ignore
      onMouseDown={handleMouseDown}
      title={t`Toggle Sidebar`}
      className={cn(
        'absolute inset-y-0 z-20 hidden w-4 -translate-x-1/2 transition-all ease-linear after:absolute after:inset-y-0 after:left-1/2 after:w-[2px] hover:after:bg-sidebar-border group-data-[side=left]:-right-4 group-data-[side=right]:left-0 sm:flex',
        'in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize',
        '[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize',
        'group-data-[collapsible=offcanvas]:translate-x-0 group-data-[collapsible=offcanvas]:after:left-full hover:group-data-[collapsible=offcanvas]:bg-sidebar',
        '[[data-side=left][data-collapsible=offcanvas]_&]:-right-2',
        '[[data-side=right][data-collapsible=offcanvas]_&]:-left-2',
        className,
      )}
      {...props}
    />
  )
})
SidebarRail.displayName = 'SidebarRail'

const SidebarInset = forwardRef<HTMLDivElement, ComponentProps<'main'>>(({ className, ...props }, ref) => {
  return (
    <main
      ref={ref}
      className={cn(
        'relative flex flex-1 flex-col bg-background',
        'peer-data-[variant=inset]:min-h-[calc(100svh-(--spacing(4)))] md:peer-data-[variant=inset]:m-2 md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-2 md:peer-data-[variant=inset]:ml-0 md:peer-data-[variant=inset]:rounded-xl md:peer-data-[variant=inset]:shadow-sm',
        className,
      )}
      {...props}
    />
  )
})
SidebarInset.displayName = 'SidebarInset'

const SidebarInput = forwardRef<ElementRef<typeof Input>, ComponentProps<typeof Input>>(
  ({ className, ...props }, ref) => {
    return (
      <Input
        ref={ref}
        data-sidebar="input"
        className={cn(
          'h-[var(--touch-height-sm)] w-full bg-background shadow-none focus-visible:ring-2 focus-visible:ring-sidebar-ring',
          className,
        )}
        {...props}
      />
    )
  },
)
SidebarInput.displayName = 'SidebarInput'

const SidebarHeader = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => {
  return <div ref={ref} data-sidebar="header" className={cn('flex flex-col gap-2 p-2', className)} {...props} />
})
SidebarHeader.displayName = 'SidebarHeader'

const SidebarFooter = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => {
  return <div ref={ref} data-sidebar="footer" className={cn('flex flex-col gap-2 p-2', className)} {...props} />
})
SidebarFooter.displayName = 'SidebarFooter'

const SidebarSeparator = forwardRef<ElementRef<typeof Separator>, ComponentProps<typeof Separator>>(
  ({ className, ...props }, ref) => {
    return (
      <Separator
        ref={ref}
        data-sidebar="separator"
        className={cn('mx-2 w-auto bg-sidebar-border', className)}
        {...props}
      />
    )
  },
)
SidebarSeparator.displayName = 'SidebarSeparator'

const SidebarContent = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => {
  return (
    <div
      ref={ref}
      data-sidebar="content"
      className={cn(
        'flex min-h-0 flex-1 flex-col gap-2 overflow-auto group-data-[collapsible=icon]:overflow-hidden',
        className,
      )}
      {...props}
    />
  )
})
SidebarContent.displayName = 'SidebarContent'

const SidebarGroup = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => {
  return (
    <div
      ref={ref}
      data-sidebar="group"
      className={cn('relative flex w-full min-w-0 flex-col p-2', className)}
      {...props}
    />
  )
})
SidebarGroup.displayName = 'SidebarGroup'

const SidebarGroupLabel = forwardRef<HTMLDivElement, ComponentProps<'div'> & { asChild?: boolean }>(
  ({ className, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'div'

    return (
      <Comp
        ref={ref}
        data-sidebar="group-label"
        className={cn(
          'duration-150 flex h-[var(--touch-height-sm)] shrink-0 items-center rounded-lg px-2 text-xs font-medium text-sidebar-foreground/70 outline-hidden ring-sidebar-ring transition-[margin,opacity] ease-linear focus-visible:ring-2 [&>svg]:size-[var(--icon-size-default)] [&>svg]:shrink-0',
          // pointer-events-none: while collapsed the label is invisible but its
          // -mt-8 slides it over the previous group's last button — without
          // this it silently blocks hover/clicks on that button's lower half.
          'group-data-[collapsible=icon]:-mt-8 group-data-[collapsible=icon]:opacity-0 group-data-[collapsible=icon]:pointer-events-none',
          className,
        )}
        {...props}
      />
    )
  },
)
SidebarGroupLabel.displayName = 'SidebarGroupLabel'

const SidebarGroupAction = forwardRef<HTMLButtonElement, ComponentProps<'button'> & { asChild?: boolean }>(
  ({ className, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button'

    return (
      <Comp
        ref={ref}
        data-sidebar="group-action"
        className={cn(
          'absolute right-3 top-3.5 flex aspect-square w-6 md:w-5 items-center justify-center rounded-lg p-0 text-sidebar-foreground outline-hidden ring-sidebar-ring transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 [&>svg]:size-[var(--icon-size-default)] [&>svg]:shrink-0',
          // Increases the hit area of the button on mobile.
          'after:absolute after:-inset-2 md:after:hidden',
          'group-data-[collapsible=icon]:hidden',
          className,
        )}
        {...props}
      />
    )
  },
)
SidebarGroupAction.displayName = 'SidebarGroupAction'

const SidebarGroupContent = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => (
  <div ref={ref} data-sidebar="group-content" className={cn('w-full text-sm', className)} {...props} />
))
SidebarGroupContent.displayName = 'SidebarGroupContent'

const SidebarMenu = forwardRef<HTMLUListElement, ComponentProps<'ul'>>(({ className, ...props }, ref) => (
  <ul ref={ref} data-sidebar="menu" className={cn('flex w-full min-w-0 flex-col gap-0.5', className)} {...props} />
))
SidebarMenu.displayName = 'SidebarMenu'

const SidebarMenuItem = forwardRef<HTMLLIElement, ComponentProps<'li'>>(({ className, ...props }, ref) => (
  <li ref={ref} data-sidebar="menu-item" className={cn('group/menu-item relative', className)} {...props} />
))
SidebarMenuItem.displayName = 'SidebarMenuItem'

const sidebarMenuButtonVariants = cva(
  // rounded-xl (not the lg atom tier): softened one step to echo the
  // composer's marquee radius, per design review.
  'peer/menu-button flex w-full items-center gap-3 overflow-hidden rounded-xl p-2 text-left text-[length:var(--font-size-body)] outline-hidden ring-sidebar-ring transition-[width,height,padding] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 group-has-data-[sidebar=menu-action]/menu-item:pr-9 md:group-has-data-[sidebar=menu-action]/menu-item:pr-8 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-[active=true]:bg-sidebar-accent data-[active=true]:font-medium data-[active=true]:text-sidebar-accent-foreground data-[state=open]:hover:bg-sidebar-accent data-[state=open]:hover:text-sidebar-accent-foreground group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-2! [&>span:last-child]:truncate [&>svg]:size-[var(--icon-size-default)] [&>svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground',
        outline:
          'bg-background shadow-[0_0_0_1px_hsl(var(--sidebar-border))] hover:bg-sidebar-accent hover:text-sidebar-accent-foreground hover:shadow-[0_0_0_1px_hsl(var(--sidebar-accent))]',
      },
      size: {
        default: 'h-[var(--touch-height-default)] md:h-8 text-[length:var(--font-size-body)]',
        sm: 'h-[var(--touch-height-sm)] md:h-7 text-xs',
        lg: 'h-[var(--touch-height-xl)] text-[length:var(--font-size-body)] group-data-[collapsible=icon]:p-0!',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

const SidebarMenuButton = forwardRef<
  HTMLButtonElement,
  ComponentProps<'button'> & {
    asChild?: boolean
    isActive?: boolean
    tooltip?: string | ComponentProps<typeof TooltipContent>
  } & VariantProps<typeof sidebarMenuButtonVariants>
>(
  (
    { asChild = false, isActive = false, variant = 'default', size = 'default', tooltip, className, onClick, ...props },
    ref,
  ) => {
    const Comp = asChild ? Slot : 'button'
    const { isMobile, state } = useSidebar()
    const { triggerSelection } = useHaptics()

    const handleClick = useCallback(
      (e: MouseEvent<HTMLButtonElement>) => {
        triggerSelection()
        onClick?.(e)
      },
      [onClick, triggerSelection],
    )

    const button = (
      <Comp
        ref={ref}
        data-sidebar="menu-button"
        data-size={size}
        data-active={isActive}
        className={cn(
          sidebarMenuButtonVariants({ variant, size }),
          state === 'collapsed' && !isMobile && '[&>svg]:text-muted-foreground',
          className,
        )}
        onClick={handleClick}
        {...props}
      />
    )

    if (!tooltip) {
      return button
    }

    if (typeof tooltip === 'string') {
      tooltip = {
        children: tooltip,
      }
    }

    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent side="right" align="center" hidden={state !== 'collapsed' || isMobile} {...tooltip} />
      </Tooltip>
    )
  },
)
SidebarMenuButton.displayName = 'SidebarMenuButton'

const SidebarMenuAction = forwardRef<
  HTMLButtonElement,
  ComponentProps<'button'> & {
    asChild?: boolean
    showOnHover?: boolean
  }
>(({ className, asChild = false, showOnHover = false, ...props }, ref) => {
  const Comp = asChild ? Slot : 'button'

  return (
    <Comp
      ref={ref}
      data-sidebar="menu-action"
      className={cn(
        'absolute right-1.5 md:right-1 top-2 md:top-1.5 flex aspect-square w-6 md:w-5 items-center justify-center rounded-lg p-0 text-sidebar-foreground outline-hidden ring-sidebar-ring transition-transform hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 peer-hover/menu-button:text-sidebar-accent-foreground [&>svg]:size-[var(--icon-size-default)] [&>svg]:shrink-0',
        // Increases the hit area of the button on mobile.
        'after:absolute after:-inset-2 md:after:hidden',
        'peer-data-[size=sm]/menu-button:top-1.5 md:peer-data-[size=sm]/menu-button:top-1',
        'peer-data-[size=default]/menu-button:top-2 md:peer-data-[size=default]/menu-button:top-1.5',
        'peer-data-[size=lg]/menu-button:top-3 md:peer-data-[size=lg]/menu-button:top-2.5',
        'group-data-[collapsible=icon]:hidden',
        showOnHover &&
          'group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 data-[state=open]:opacity-100 peer-data-[active=true]/menu-button:text-sidebar-accent-foreground md:opacity-0',
        className,
      )}
      {...props}
    />
  )
})
SidebarMenuAction.displayName = 'SidebarMenuAction'

const SidebarMenuBadge = forwardRef<HTMLDivElement, ComponentProps<'div'>>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    data-sidebar="menu-badge"
    className={cn(
      'absolute right-1.5 md:right-1 flex h-6 min-w-6 md:h-5 md:min-w-5 items-center justify-center rounded-lg px-1 text-xs font-medium tabular-nums text-sidebar-foreground select-none pointer-events-none',
      'peer-hover/menu-button:text-sidebar-accent-foreground peer-data-[active=true]/menu-button:text-sidebar-accent-foreground',
      'peer-data-[size=sm]/menu-button:top-1.5 md:peer-data-[size=sm]/menu-button:top-1',
      'peer-data-[size=default]/menu-button:top-2 md:peer-data-[size=default]/menu-button:top-1.5',
      'peer-data-[size=lg]/menu-button:top-3 md:peer-data-[size=lg]/menu-button:top-2.5',
      'group-data-[collapsible=icon]:hidden',
      className,
    )}
    {...props}
  />
))
SidebarMenuBadge.displayName = 'SidebarMenuBadge'

const SidebarMenuSkeleton = forwardRef<
  HTMLDivElement,
  ComponentProps<'div'> & {
    showIcon?: boolean
  }
>(({ className, showIcon = false, ...props }, ref) => {
  // Random width between 50 to 90%.
  const width = useMemo(() => {
    return `${Math.floor(Math.random() * 40) + 50}%`
  }, [])

  return (
    <div
      ref={ref}
      data-sidebar="menu-skeleton"
      className={cn('rounded-lg h-[var(--touch-height-default)] flex gap-2 px-2 items-center', className)}
      {...props}
    >
      {showIcon && (
        <Skeleton className="size-[var(--icon-size-default)] rounded-lg" data-sidebar="menu-skeleton-icon" />
      )}
      <Skeleton
        className="h-4 flex-1 max-w-(--skeleton-width)"
        data-sidebar="menu-skeleton-text"
        style={
          {
            '--skeleton-width': width,
          } as CSSProperties
        }
      />
    </div>
  )
})
SidebarMenuSkeleton.displayName = 'SidebarMenuSkeleton'

const SidebarMenuSub = forwardRef<HTMLUListElement, ComponentProps<'ul'>>(({ className, ...props }, ref) => (
  <ul
    ref={ref}
    data-sidebar="menu-sub"
    className={cn(
      'mx-3.5 flex min-w-0 translate-x-px flex-col gap-1 border-l border-sidebar-border px-2.5 py-0.5',
      'group-data-[collapsible=icon]:hidden',
      className,
    )}
    {...props}
  />
))
SidebarMenuSub.displayName = 'SidebarMenuSub'

const SidebarMenuSubItem = forwardRef<HTMLLIElement, ComponentProps<'li'>>(({ ...props }, ref) => (
  <li ref={ref} {...props} />
))
SidebarMenuSubItem.displayName = 'SidebarMenuSubItem'

const SidebarMenuSubButton = forwardRef<
  HTMLAnchorElement,
  ComponentProps<'a'> & {
    asChild?: boolean
    size?: 'sm' | 'md'
    isActive?: boolean
  }
>(({ asChild = false, size = 'md', isActive, className, ...props }, ref) => {
  const Comp = asChild ? Slot : 'a'

  return (
    <Comp
      ref={ref}
      data-sidebar="menu-sub-button"
      data-size={size}
      data-active={isActive}
      className={cn(
        'flex h-7 min-w-0 -translate-x-px items-center gap-2 overflow-hidden rounded-lg px-2 text-sidebar-foreground outline-hidden ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 active:bg-sidebar-accent active:text-sidebar-accent-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&>span:last-child]:truncate [&>svg]:size-5 md:[&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-sidebar-accent-foreground',
        'data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground',
        size === 'sm' && 'text-xs',
        size === 'md' && 'text-sm',
        'group-data-[collapsible=icon]:hidden',
        className,
      )}
      {...props}
    />
  )
})
SidebarMenuSubButton.displayName = 'SidebarMenuSubButton'

export {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarInset,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarRail,
  SidebarSeparator,
  SidebarTrigger,
  useSidebar,
}
