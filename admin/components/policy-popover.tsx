/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Settings2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useIsMobile } from '@/hooks/use-mobile'
import { HeaderControlPortal, mobileSecondHeaderControl } from './header-control'

/**
 * A page's policy switches, in a popover behind a settings button in its header. On desktop the
 * button sits left of the "+" create action; on phones it is a top-right circle, as the audit log's
 * filters are.
 */
export const PolicyPopover = ({ label, children }: { label: string; children: ReactNode }) => {
  const { isMobile } = useIsMobile()
  return (
    <HeaderControlPortal>
      <Popover>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className={isMobile ? mobileSecondHeaderControl.className : undefined}
            style={isMobile ? mobileSecondHeaderControl.style : undefined}
            aria-label={label}
          >
            <Settings2 />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-5">
          {children}
        </PopoverContent>
      </Popover>
    </HeaderControlPortal>
  )
}
