/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { MobileForegroundPortalProvider } from '@/components/ui/mobile-foreground-portal'
import { CreateItemProvider } from '@/components/create-item/context'
import { CreateItemLayout } from '@/components/create-item/create-item-layout'
import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { mobileHeaderControlFillClass } from '@/components/ui/modal-styles'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { useSettings } from '@/hooks/use-settings'
import { cn } from '@/lib/utils'
import { PageFallback } from '@/loading'
import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowLeft, ChevronLeft, X } from 'lucide-react'
import { Suspense, useState } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router'
import { useSettingsModalNavigation } from './settings-location'
import { SettingsNav } from './settings-nav'
import { type SettingsLayout, useSettingsLayout } from './use-settings-layout'
import {
  devSettingsSectionGroup,
  settingsHomePath,
  settingsSectionGroups,
  voiceSettingsPath,
} from './settings-sections'

const isSettingsIndex = (pathname: string) => pathname === '/settings' || pathname === '/settings/'

const navVariants = { split: 'sidebar', compact: 'list', phone: 'phone' } as const satisfies Record<
  SettingsLayout,
  string
>

/** The desktop close button, in the modal's top-right corner. */
const SettingsCloseButton = ({ onClick }: { onClick: () => void }) => {
  const { t } = useLingui()
  return (
    <Button
      variant="ghost"
      size="icon"
      className="absolute right-3 top-3 z-10 text-muted-foreground"
      aria-label={t`Close settings`}
      onClick={onClick}
    >
      <X />
    </Button>
  )
}

/**
 * Settings as a modal over the app, at `/settings/:section`. A wide window shows the section list
 * and the section side by side; a phone or a narrow window shows the list at `/settings` and one
 * section at a time, with a way back to the list (see `useSettingsLayout`).
 */
export const SettingsModal = () => {
  const { t } = useLingui()
  const { pathname } = useLocation()
  const layout = useSettingsLayout()
  const isMobile = layout === 'phone'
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

  // Phones and narrow windows show one pane at a time: the section list at `/settings`, a section elsewhere.
  const singlePane = layout !== 'split'
  const showingList = singlePane && isSettingsIndex(pathname)
  // The section a single pane came back from, so the list can put focus on its row.
  const [returnedFrom, setReturnedFrom] = useState<string>()
  const backToList = () => {
    setReturnedFrom(pathname)
    goToSection('/settings')
  }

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

        {(!singlePane || showingList) && (
          <SettingsNav
            groups={groups}
            variant={navVariants[layout]}
            focusPath={showingList ? returnedFrom : undefined}
            onSelect={goToSection}
          />
        )}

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
                onClick={backToList}
              >
                <ArrowLeft />
              </Button>
            ) : (
              <>
                {/* A narrow window has no sidebar, so a section links back to the list. It sits in the
                    strip above the title that clears the close button; an open item page brings its own. */}
                {layout === 'compact' && (
                  <button
                    type="button"
                    onClick={backToList}
                    className={cn(
                      'absolute left-7 top-3.5 z-10 flex cursor-pointer items-center gap-0.5 rounded-md px-1 py-1.5 text-sm text-muted-foreground hover:text-foreground',
                      'group-has-[[data-slot=settings-detail-page]]/settings:hidden',
                    )}
                  >
                    <ChevronLeft className="size-4" />
                    <Trans>All settings</Trans>
                  </button>
                )}
                <SettingsCloseButton onClick={close} />
              </>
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

        {showingList &&
          (isMobile ? (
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
          ) : (
            <SettingsCloseButton onClick={close} />
          ))}
      </DialogContent>
    </Dialog>
  )
}

/**
 * `/settings` itself. On a phone or in a narrow window the modal shows the section list there; in
 * a wide window the list is always visible, so the index opens the first section, keeping the history state that says
 * what Settings opened over.
 */
export const SettingsIndex = () => {
  const layout = useSettingsLayout()
  const location = useLocation()
  if (layout !== 'split') {
    return null
  }
  return <Navigate to={settingsHomePath} replace state={location.state} />
}
