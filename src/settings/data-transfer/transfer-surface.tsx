/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { DrawerDescription, DrawerTitle } from '@/components/ui/drawer'
import { MobileActionSheetFooter, MobileActionSheetShell } from '@/components/ui/mobile-action-sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'
import { createContext, useContext, useRef, type ReactNode } from 'react'

/** Which surface a transfer step is drawn on, and how its Cancel closes it. */
type TransferSurfaceValue = { kind: 'dialog' | 'sheet'; dismiss: () => void }

const TransferSurfaceContext = createContext<TransferSurfaceValue>({ kind: 'dialog', dismiss: () => {} })

/** Marks the button a step's sheet focuses when it opens, as the dialog's Cancel or `autoFocus` does. */
export const initialFocusProps = { 'data-initial-focus': '' } as const

type TransferSurfaceProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Where focus goes once the surface has closed, or null to leave it to the surface. */
  returnFocusTo: () => HTMLElement | null
  children: ReactNode
}

/**
 * The surface an export or import dialog is drawn on: a bottom sheet on mobile, an alert dialog on desktop. Both are
 * capped to the screen, with the title and the actions in view and the rest scrolling between them, so a long step
 * never pushes its buttons off a small screen or a short window.
 */
export const TransferSurface = ({ open, onOpenChange, returnFocusTo, children }: TransferSurfaceProps) => {
  const { isMobile } = useIsMobile()
  const sheet = useRef<HTMLDivElement>(null)
  const dismiss = () => onOpenChange(false)

  if (isMobile) {
    return (
      <MobileActionSheetShell
        open={open}
        onOpenChange={onOpenChange}
        role="alertdialog"
        initialFocus={() => sheet.current?.querySelector<HTMLElement>('[data-initial-focus]') ?? true}
        finalFocus={() => returnFocusTo() ?? true}
      >
        <TransferSurfaceContext.Provider value={{ kind: 'sheet', dismiss }}>
          <div ref={sheet} className="flex min-h-0 flex-1 flex-col">
            {children}
          </div>
        </TransferSurfaceContext.Provider>
      </MobileActionSheetShell>
    )
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0"
        onCloseAutoFocus={(event) => {
          const target = returnFocusTo()
          if (target) {
            event.preventDefault()
            target.focus()
          }
        }}
      >
        <TransferSurfaceContext.Provider value={{ kind: 'dialog', dismiss }}>
          {children}
        </TransferSurfaceContext.Provider>
      </AlertDialogContent>
    </AlertDialog>
  )
}

type TransferStepLayoutProps = {
  title: string
  /** Marks the title for e2e. */
  titleTestId?: string
  description: ReactNode
  descriptionClassName?: string
  /** Shown above a centred title: a result's icon. */
  icon?: ReactNode
  /** What scrolls between the description and the actions. */
  children?: ReactNode
  footer: ReactNode
}

/**
 * One step of a transfer dialog, laid out for its surface: the title (and icon) stay at the top and the actions at the
 * bottom, while the description and the body scroll between them.
 */
export const TransferStepLayout = ({
  title,
  titleTestId,
  description,
  descriptionClassName,
  icon,
  children,
  footer,
}: TransferStepLayoutProps) => {
  const { kind } = useContext(TransferSurfaceContext)
  const centred = icon !== undefined

  if (kind === 'sheet') {
    return (
      <>
        <div className={cn('flex shrink-0 flex-col gap-2 px-4 pt-2', centred && 'text-center')}>
          {icon}
          <DrawerTitle className="text-lg leading-none" data-testid={titleTestId}>
            {title}
          </DrawerTitle>
        </div>
        <div className={cn('flex min-h-0 flex-col gap-4 overflow-y-auto px-4 pt-2 pb-4', centred && 'text-center')}>
          <DrawerDescription className={cn('text-[length:var(--font-size-sm)]', descriptionClassName)}>
            {description}
          </DrawerDescription>
          {children}
        </div>
        <MobileActionSheetFooter className="px-4 pb-[var(--modal-footer-inset)]">{footer}</MobileActionSheetFooter>
      </>
    )
  }

  return (
    <>
      <AlertDialogHeader className={cn('shrink-0', centred && 'sm:text-center')}>
        {icon}
        <AlertDialogTitle data-testid={titleTestId}>{title}</AlertDialogTitle>
      </AlertDialogHeader>
      <div className={cn('mt-2 flex min-h-0 flex-col gap-4 overflow-y-auto', centred && 'text-center')}>
        <AlertDialogDescription className={descriptionClassName}>{description}</AlertDialogDescription>
        {children}
      </div>
      <AlertDialogFooter className="mt-4 shrink-0">{footer}</AlertDialogFooter>
    </>
  )
}

/** A step's Cancel: the dialog's own, which it focuses first, or a sheet button that closes it and is focused first. */
export const TransferCancelButton = ({ children }: { children: ReactNode }) => {
  const { kind, dismiss } = useContext(TransferSurfaceContext)
  if (kind === 'dialog') {
    return <AlertDialogCancel>{children}</AlertDialogCancel>
  }
  return (
    <Button variant="outline" onClick={dismiss} {...initialFocusProps}>
      {children}
    </Button>
  )
}
