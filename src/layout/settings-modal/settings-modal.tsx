/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MobileForegroundPortalProvider } from '@/components/ui/mobile-foreground-portal'
import { CreateItemProvider } from '@/components/create-item/context'
import { CreateItemLayout } from '@/components/create-item/create-item-layout'
import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { mobileHeaderControlFillClass } from '@/components/ui/modal-styles'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useIsMobile } from '@/hooks/use-mobile'
import { useSettings } from '@/hooks/use-settings'
import { cn } from '@/lib/utils'
import { PageFallback } from '@/loading'
import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowLeft, X } from 'lucide-react'
import { Suspense } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router'
import { useSettingsModalNavigation } from './settings-location'
import { SettingsNav } from './settings-nav'
import {
  devSettingsSectionGroup,
  settingsHomePath,
  settingsSectionGroups,
  voiceSettingsPath,
} from './settings-sections'

const isSettingsIndex = (pathname: string) => pathname === '/settings' || pathname === '/settings/'

/**
 * Settings as a modal over the app, at `/settings/:section`. Desktop shows the section list and
 * the section side by side; a phone shows the list at `/settings` and one section at a time,
 * with Back to the list.
 */
export const SettingsModal = () => {
  const { t } = useLingui()
  const { pathname } = useLocation()
  const { isMobile } = useIsMobile()
  const { goToSection, close } = useSettingsModalNavigation()
  const { experimentalFeatureVoice } = useSettings({ experimental_feature_voice: false })

  // Voice settings only configure a custom provider behind the experimental flag.
  const groups = [
    ...settingsSectionGroups.map((group) => ({
      ...group,
      sections: group.sections.filter(
        (section) => experimentalFeatureVoice.value || section.path !== voiceSettingsPath,
      ),
    })),
    ...(import.meta.env.DEV ? [devSettingsSectionGroup] : []),
  ]

  const showingList = isMobile && isSettingsIndex(pathname)

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        showCloseButton={false}
        fullScreen={isMobile}
        className={cn(
          // Settings pages paint the page background, so the modal does too (the shared modal
          // surface switches to the card colour in dark mode, which would frame each page).
          'group/settings flex gap-0 overflow-hidden bg-background p-0 dark:bg-background',
          isMobile
            ? 'h-dvh'
            : 'h-[min(760px,calc(100dvh-4rem))] w-[calc(100vw-4rem)] border border-border/70 sm:max-w-[1040px]',
        )}
      >
        <DialogTitle className="sr-only">
          <Trans>Settings</Trans>
        </DialogTitle>
        <DialogDescription className="sr-only">
          <Trans>Your preferences and the resources agents use.</Trans>
        </DialogDescription>

        {(!isMobile || showingList) && <SettingsNav groups={groups} asList={isMobile} onSelect={goToSection} />}

        {!showingList && (
          <div className="relative flex min-w-0 flex-1 flex-col">
            {/* Phone: a floating back button in the page header's control family — the page itself
                draws the centred title and any top-right search, and the list holds the close button. */}
            {isMobile ? (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t`All settings`}
                className={cn(
                  mutedIconButtonClass,
                  mobileHeaderControlFillClass,
                  'absolute left-2 z-30',
                  // An open item page brings its own back button, to its section's list.
                  'group-has-[[data-slot=settings-detail-page]]/settings:hidden',
                )}
                style={{ top: 'var(--header-control-top)' }}
                onClick={() => goToSection('/settings')}
              >
                <ArrowLeft />
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                className="absolute right-3 top-3 z-10 text-muted-foreground"
                aria-label={t`Close settings`}
                onClick={close}
              >
                <X />
              </Button>
            )}
            {/* On a phone a page draws its title and actions (create pill, search button) into the
                foreground portal; this one lives inside the modal, not the app shell it covers. */}
            <MobileForegroundPortalProvider>
              {/* Its own panel state, so a panel a Settings page opens is drawn here and not also by
                  the page underneath, whose layout reads the shell's provider. */}
              <CreateItemProvider pathname={pathname}>
                <CreateItemLayout>
                  {/* Pages set their own even margins here (the in-settings variant); the close button
                      sits in the corner above a page's title row, so no gutter is reserved for it. */}
                  <div data-slot="settings-content" className="h-full overflow-y-auto">
                    <Suspense fallback={<PageFallback />}>
                      <Outlet />
                    </Suspense>
                  </div>
                </CreateItemLayout>
              </CreateItemProvider>
            </MobileForegroundPortalProvider>
          </div>
        )}

        {showingList && (
          <Button
            variant="ghost"
            size="icon"
            className="absolute right-2 text-muted-foreground"
            style={{ top: 'var(--header-control-top)' }}
            aria-label={t`Close settings`}
            onClick={close}
          >
            <X />
          </Button>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * `/settings` itself. On a phone the modal shows the section list there; on desktop the list is
 * always visible, so the index opens the first section, keeping the history state that says
 * what Settings opened over.
 */
export const SettingsIndex = () => {
  const { isMobile } = useIsMobile()
  const location = useLocation()
  if (isMobile) {
    return null
  }
  return <Navigate to={settingsHomePath} replace state={location.state} />
}
