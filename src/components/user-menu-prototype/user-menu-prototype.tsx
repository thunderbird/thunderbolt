/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { MessageCirclePlus, PanelLeft, Search, SquarePen } from 'lucide-react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { ResponsivePopover } from '@/components/ui/responsive-popover'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

import { isSignedIn, type AccountState, type SignedOutBehavior } from './user-menu-model'
import { UserMenuContent } from './user-menu-content'
import { UserMenuTrigger } from './user-menu-trigger'

/**
 * Design prototype for THU-1508: the bottom-left cloud icon becomes a user
 * control that opens an account menu. Nothing reads or changes real auth,
 * sync or language state.
 */

export type UserMenuPrototypeProps = {
  state?: AccountState
  /** The desktop sidebar collapsed to its icon rail. */
  collapsed?: boolean
  signedOutBehavior?: SignedOutBehavior
  /** Web builds also offer the desktop app download. */
  showDownload?: boolean
  startOpen?: boolean
}

const sampleChats = ['Lisbon trip', 'Quarterly planning notes', 'Recipe ideas for Sunday', 'Rust lifetimes question']

export const UserMenuPrototype = ({
  state = 'synced',
  collapsed = false,
  signedOutBehavior = 'menu',
  showDownload = false,
  startOpen = false,
}: UserMenuPrototypeProps) => {
  const { t } = useLingui()
  const { isMobile } = useIsMobile()
  const [open, setOpen] = useState(startOpen && state !== 'loading')
  const [signInShown, setSignInShown] = useState(false)
  const opensMenu = isSignedIn(state) || signedOutBehavior === 'menu'
  const showSignIn = () => {
    setOpen(false)
    setSignInShown(true)
  }
  const isCollapsed = collapsed && !isMobile

  const trigger = (
    <UserMenuTrigger
      state={state}
      collapsed={isCollapsed}
      open={open}
      signedOutOpensMenu={signedOutBehavior === 'menu'}
      onClick={opensMenu ? undefined : showSignIn}
      className={cn(isMobile && 'w-auto bg-sidebar-accent pr-3')}
    />
  )

  const control =
    state === 'loading' || !opensMenu ? (
      trigger
    ) : (
      <ResponsivePopover
        open={open}
        onOpenChange={setOpen}
        title={t`Account menu`}
        trigger={trigger}
        mobileMenu={{ forceBackdrop: true }}
        desktopMenu={{
          side: isCollapsed ? 'right' : 'top',
          align: isCollapsed ? 'end' : 'start',
          sideOffset: 6,
          collisionPadding: 8,
          className: 'w-[17.5rem] p-0 rounded-2xl shadow-lg overflow-hidden',
          onOpenAutoFocus: (event) => event.preventDefault(),
        }}
      >
        <UserMenuContent
          state={state}
          onClose={() => setOpen(false)}
          onSignIn={showSignIn}
          showDownload={showDownload}
        />
      </ResponsivePopover>
    )

  return (
    <div className="flex h-screen bg-background text-foreground">
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground',
          isMobile ? 'w-full' : isCollapsed ? 'w-14 items-center' : 'w-64',
        )}
      >
        <div
          className={cn(
            'flex h-[var(--touch-height-xl)] items-center gap-1 px-2',
            isCollapsed && 'flex-col justify-center',
          )}
        >
          <Button variant="ghost" size="icon" aria-label={t`Toggle sidebar`} className="text-muted-foreground">
            <PanelLeft />
          </Button>
          {!isCollapsed && (
            <Button variant="ghost" size="icon" aria-label={t`Search`} className="ml-auto text-muted-foreground">
              <Search />
            </Button>
          )}
        </div>
        <nav className={cn('flex min-h-0 flex-1 flex-col gap-0.5 px-2', isCollapsed && 'items-center')}>
          {isCollapsed ? (
            <Button variant="ghost" size="icon" aria-label={t`New chat`} className="text-muted-foreground">
              <SquarePen />
            </Button>
          ) : (
            <>
              <div className="flex items-center gap-2 rounded-xl bg-sidebar-accent px-3 py-2 text-[length:var(--font-size-body)]">
                <SquarePen className="size-4" />
                <Trans>New Chat</Trans>
              </div>
              <p className="px-3 pt-4 pb-1 text-xs font-medium text-muted-foreground">
                <Trans>Recent</Trans>
              </p>
              {sampleChats.map((title) => (
                <div key={title} className="truncate rounded-xl px-3 py-2 text-[length:var(--font-size-body)]">
                  {title}
                </div>
              ))}
            </>
          )}
        </nav>
        <div className={cn('p-2', isMobile && 'flex items-center gap-2 pb-6')}>
          <div className={cn('min-w-0', isMobile ? 'flex-1' : 'w-full', isCollapsed && 'flex justify-center')}>
            {control}
          </div>
          {isMobile && (
            <Button type="button" size="lg" className="shrink-0 rounded-full">
              <MessageCirclePlus className="size-[var(--icon-size-default)]" />
              <Trans>New Chat</Trans>
            </Button>
          )}
        </div>
      </aside>
      {!isMobile && (
        <main className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          {signInShown ? (
            <div className="rounded-2xl border border-border bg-card px-6 py-5 text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>The "Connect to Thunderbolt" sign-in dialog would open here.</Trans>{' '}
              <button type="button" className="underline underline-offset-4" onClick={() => setSignInShown(false)}>
                <Trans>Dismiss</Trans>
              </button>
            </div>
          ) : (
            <p className="max-w-sm text-[length:var(--font-size-sm)] text-muted-foreground">
              <Trans>Chat area. The account control is at the bottom left of the sidebar.</Trans>
            </p>
          )}
        </main>
      )}
    </div>
  )
}
