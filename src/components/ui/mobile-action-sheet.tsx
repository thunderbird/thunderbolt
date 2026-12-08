/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ComponentProps, ReactNode } from 'react'

import { Drawer, DrawerContent, DrawerDescription, DrawerHandle, DrawerTitle } from '@/components/ui/drawer'
import { modalFieldSurfaceClass } from '@/components/ui/modal-styles'
import { cn } from '@/lib/utils'

type MobileActionSheetShellProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
  initialFocus?: ComponentProps<typeof DrawerContent>['initialFocus']
  finalFocus?: ComponentProps<typeof DrawerContent>['finalFocus']
  portalContainer?: ComponentProps<typeof DrawerContent>['portalContainer']
  role?: 'dialog' | 'alertdialog'
}

/**
 * The bottom sheet itself, with its grab handle and nothing else, for a sheet that lays out its own title and actions
 * (such as one that keeps them in view while its body scrolls). Its height is capped by the drawer.
 */
export const MobileActionSheetShell = ({
  open,
  onOpenChange,
  children,
  initialFocus,
  finalFocus,
  portalContainer,
  role = 'dialog',
}: MobileActionSheetShellProps) => (
  <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="down">
    <DrawerContent
      forceBackdrop
      portalContainer={portalContainer}
      initialFocus={initialFocus}
      finalFocus={finalFocus}
      role={role}
      className={modalFieldSurfaceClass}
    >
      <DrawerHandle className="mb-1 mt-2" />
      {children}
    </DrawerContent>
  </Drawer>
)

type MobileActionSheetProps = MobileActionSheetShellProps & {
  title: string
  description?: ReactNode
}

/**
 * Bottom sheet for compact mobile prompts and confirmations.
 * It follows the software keyboard and preserves dialog semantics.
 */
export const MobileActionSheet = ({ title, description, children, ...shell }: MobileActionSheetProps) => (
  <MobileActionSheetShell {...shell}>
    <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-4 pb-[var(--modal-footer-inset)] pt-2">
      <div className="flex shrink-0 flex-col gap-2">
        <DrawerTitle className="text-lg leading-none">{title}</DrawerTitle>
        {description && (
          <DrawerDescription className="text-[length:var(--font-size-sm)]">{description}</DrawerDescription>
        )}
      </div>
      {children}
    </div>
  </MobileActionSheetShell>
)

/** Stacks sheet actions with the safest action closest to the bottom edge. */
export const MobileActionSheetFooter = ({ className, ...props }: ComponentProps<'div'>) => (
  <div className={cn('flex shrink-0 flex-col-reverse gap-2', className)} {...props} />
)
