/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n } from '@lingui/core'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import {
  CloudAlert,
  CloudOff,
  Download,
  Loader2,
  LogOut,
  MessageCirclePlus,
  RefreshCw,
  ChevronDown,
  Settings,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { type ReactNode, useRef, useState, useTransition } from 'react'
import { useNavigate } from 'react-router'
import { flushSync } from 'react-dom'

import type { User } from '@shared/types/auth'

import { selectConfigSettled, selectMinimalMode, useConfigStore } from '@/api/config-store'
import { LogoutModal } from '@/components/logout-modal'
import { BrandGradientIcon } from '@/components/ui/brand-gradient-icon'
import { Button } from '@/components/ui/button'
import { mobileCardMenuItemClass } from '@/components/ui/mobile-card-menu'
import { NavLink } from '@/components/ui/nav-link'
import { ResponsivePopover } from '@/components/ui/responsive-popover'
import { MobileSidebarScrim } from '@/components/ui/scrim'
import {
  SidebarFooter as ShadcnSidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { useAuth, useSignInModal } from '@/contexts'
import { useE2eeReady } from '@/hooks/use-e2ee-ready'
import { supportsKeyStoreLock } from '@/crypto/key-store-lock'
import { encryptedSyncUpgradeMessage } from '@/lib/encrypted-sync-support'
import { useCreateNewChat } from '@/hooks/use-create-new-chat'
import { useIsAdmin } from '@/hooks/use-is-admin'
import { useOpenSettings } from '@/layout/settings-modal'
import { cloudSyncSettingsPath } from '@/layout/settings-modal/settings-sections'
import { shortcutLabel } from '@/lib/shortcut-label'
import { navTooltip } from '@/layout/sidebar/nav-tooltip'
import { useHaptics } from '@/hooks/use-haptics'
import type { Formatters } from '@/i18n/format'
import { useFormatters } from '@/i18n/use-formatters'
import { usePowerSyncStatus, type PowerSyncConnectionStatus } from '@/hooks/use-powersync-status'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { reconnectSync } from '@/db/powersync/sync-state'
import { getDownloadUrl } from '@/lib/download-links'
import { isWebDesktopPlatform, isTauri } from '@/lib/platform'
import { accountInitials } from '@/lib/account-initials'
import { cn } from '@/lib/utils'

const showAppDownloads = import.meta.env.VITE_SHOW_APP_DOWNLOADS === 'true'

const openLink = (url: string) => window.open(url, '_blank', 'noopener,noreferrer')

type SidebarFooterProps = {
  className?: string
}

type AccountMenuItem = {
  icon: ReactNode
  label: string
  /** A keyboard shortcut shown right-aligned, e.g. `⌘,`. */
  shortcut?: string
  onClick?: () => void
  to?: string
  onNavigate?: () => void
}

const AccountMenuItemButton = ({ icon, label, shortcut, onClick, to, onNavigate }: AccountMenuItem) => {
  const className = cn(mobileCardMenuItemClass, 'py-2')
  const content = (
    <>
      {icon}
      <span className="flex-1 text-left">{label}</span>
      {shortcut && (
        <kbd aria-hidden="true" className="font-sans text-xs text-muted-foreground max-md:hidden">
          {shortcut}
        </kbd>
      )}
    </>
  )

  if (to) {
    return (
      <NavLink to={to} className={className} onClick={onNavigate}>
        {content}
      </NavLink>
    )
  }

  return (
    <button type="button" onClick={onClick} className={className}>
      {content}
    </button>
  )
}

const iconSize = 'size-[var(--icon-size-default)]'

/** The account's initials in a circle — the account button's and the menu header's avatar. */
const AccountAvatar = ({ initials, className }: { initials: string; className?: string }) => (
  <span
    aria-hidden="true"
    className={cn(
      'flex shrink-0 items-center justify-center rounded-full bg-sidebar-accent font-medium text-sidebar-accent-foreground',
      className,
    )}
  >
    {initials}
  </span>
)

/** Lucide's Cloud outline drawn with the brand gradient stroke — the healthy
 *  "sync connected" state. */
const GradientCloud = ({ className }: { className?: string }) => (
  <BrandGradientIcon className={className}>
    {/* Path data mirrors lucide-react's Cloud so the glyph stays identical. */}
    {(stroke) => <path stroke={stroke} d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />}
  </BrandGradientIcon>
)

/**
 * Single cloud glyph carrying both auth and sync state:
 * - logged out            → muted CloudOff
 * - logged in, sync off   → muted CloudOff ("connected account, not syncing")
 * - syncing, connecting   → spinner
 * - syncing, offline      → amber CloudAlert ("will sync when back online")
 * - syncing, connected    → brand gradient cloud, the healthy steady state
 *
 * Exported for tests/reuse.
 */
export const SyncStateIcon = ({
  isLoggedIn,
  syncEnabled,
  connectionStatus,
}: {
  isLoggedIn: boolean
  syncEnabled: boolean
  connectionStatus: PowerSyncConnectionStatus
}) => {
  if (!isLoggedIn || !syncEnabled) {
    return <CloudOff className={cn(iconSize, 'shrink-0 text-muted-foreground')} />
  }
  if (connectionStatus === 'connecting') {
    return <Loader2 className={cn(iconSize, 'shrink-0 animate-spin text-muted-foreground')} />
  }
  if (connectionStatus !== 'connected') {
    return <CloudAlert className={cn(iconSize, 'shrink-0 text-warning')} />
  }
  return <GradientCloud className={cn(iconSize, 'shrink-0')} />
}

/**
 * Human status line for the account menu's Cloud Sync section. Exported for tests.
 *
 * Takes `i18n` and the formatters rather than resolving either through the
 * global: the copy has to follow the active catalog, and one branch
 * interpolates a runtime value, so the descriptors can't all live at module
 * scope.
 */
export const syncStatusText = (
  i18n: I18n,
  formatters: Formatters,
  syncEnabled: boolean,
  connectionStatus: PowerSyncConnectionStatus,
  hasSynced: boolean,
  lastSyncedAt: Date | null,
): string => {
  if (!syncEnabled) {
    return i18n._(msg`Sync is off.`)
  }
  if (connectionStatus === 'connecting') {
    return i18n._(msg`Connecting…`)
  }
  if (connectionStatus !== 'connected') {
    return i18n._(msg`Offline. Changes will sync when back online.`)
  }
  if (hasSynced && lastSyncedAt) {
    const secondsAgo = (Date.now() - lastSyncedAt.getTime()) / 1000
    if (secondsAgo < 60) {
      return i18n._(msg`Just synced`)
    }
    const relative = formatters.relativeTime(lastSyncedAt)
    return i18n._(msg`Synced ${relative}`)
  }
  return i18n._(msg`Connected`)
}

export const SidebarFooter = ({ className }: SidebarFooterProps) => {
  const { i18n, t } = useLingui()
  const minimalMode = useConfigCapability(selectMinimalMode)
  const configLoaded = useConfigStore(selectConfigSettled)
  const formatters = useFormatters()
  const authClient = useAuth()
  const { isMobile, closeMobileSidebar, state } = useSidebar()
  const { openSignInModal } = useSignInModal()
  const [logoutModalOpen, setLogoutModalOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const accountTriggerRef = useRef<HTMLButtonElement>(null)
  const [isReconnecting, startReconnect] = useTransition()
  const { triggerImpact } = useHaptics()
  const navigate = useNavigate()

  const handleMenuOpenChange = (open: boolean) => {
    triggerImpact('light')
    setMenuOpen(open)
  }

  // Release the drawer's focus boundary before a sibling modal opens.
  const closeMenu = () => flushSync(() => setMenuOpen(false))

  const restoreAccountFocus = (event: Event) => {
    event.preventDefault()
    accountTriggerRef.current?.focus()
  }

  const isDesktopCollapsed = !isMobile && state === 'collapsed'

  const showDownloadAppButton = showAppDownloads && !isTauri() && isWebDesktopPlatform()

  const { connectionStatus, hasSynced, lastSyncedAt } = usePowerSyncStatus()
  const syncEnabled = useLocalSettingsStore((state) => state.syncEnabled)

  const e2eeReady = useE2eeReady()
  const syncUnsupported = syncEnabled && e2eeReady && !supportsKeyStoreLock()
  const createNewChat = useCreateNewChat()
  const openSettings = useOpenSettings()
  const isAdmin = useIsAdmin()

  // Close the drawer before navigating, like the chats rail's own "New chat"
  // row: the drawer traps focus while it animates out, so navigating first
  // would leave the new chat's composer unable to take focus (and mounting
  // the destination mid-animation is what makes the close visibly jank).
  const handleNewChat = async () => {
    triggerImpact('light')
    await closeMobileSidebar()
    createNewChat()
  }

  const { data: session, isPending } = authClient.useSession()
  // Treat anonymous sessions as logged-out for the footer UI: anonymous users have a
  // synthetic email and no real account, so showing them as "logged in" is misleading.
  // The Sign In affordance (below) is the correct surface for them to upgrade.
  // better-auth's inferred session-user shape carries plugin fields loosely
  // (`isAnonymous: boolean | null | undefined`) and omits app-only columns
  // like `isNew`, so it isn't assignable to the full shared `User`. The
  // footer reads exactly these fields — declare that instead of casting, so
  // a better-auth shape drift fails the type-check here.
  const sessionUser: (Pick<User, 'name' | 'email'> & { isAnonymous?: boolean | null }) | undefined = session?.user
  const user = sessionUser?.isAnonymous ? null : sessionUser

  const displayName = user?.name ?? null
  const displayEmail = user?.email

  const handleMenuAction = (action: () => void) => {
    closeMenu()
    action()
  }

  // Close the menu and, on a phone, the drawer before going somewhere else (see `handleNewChat`).
  const leaveMenuTo = async (go: () => void) => {
    closeMenu()
    await closeMobileSidebar()
    go()
  }

  const handleRetry = () => {
    startReconnect(async () => {
      await reconnectSync()
    })
  }

  const stateIcon = <SyncStateIcon isLoggedIn={!!user} syncEnabled={syncEnabled} connectionStatus={connectionStatus} />

  // Accounts without a name/email label collapse to an icon-only perfect circle. A blank name
  // (an account created with an empty one) falls through to the email, like a missing one.
  const accountLabel = displayName?.trim() || displayEmail?.trim() || ''
  const initials = accountInitials(displayName, displayEmail)

  // Full-radius and sized to hug its content on the left edge of the footer.
  const pillClassName = (hasLabel: boolean) =>
    cn(
      'flex h-[var(--touch-height-lg)] max-w-full min-w-0 cursor-pointer items-center rounded-full md:h-[var(--touch-height-default)]',
      hasLabel ? 'w-fit gap-2 px-3' : 'w-[var(--touch-height-lg)] justify-center md:w-[var(--touch-height-default)]',
      'text-[length:var(--font-size-body)] transition-colors',
      'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring',
      menuOpen && 'bg-sidebar-accent text-sidebar-accent-foreground',
    )

  // The expanded desktop account button: a full-width row, like the sidebar's own rows.
  const accountRowClassName = cn(
    'flex h-[var(--touch-height-default)] w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-1.5',
    'text-[length:var(--font-size-body)] transition-colors',
    'hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring',
    menuOpen && 'bg-sidebar-accent text-sidebar-accent-foreground',
  )

  const collapsedButtonClass =
    'flex size-[var(--touch-height-default)] cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-sidebar-accent focus-visible:bg-sidebar-accent focus-visible:outline-2 focus-visible:outline-ring'

  const isConnecting = connectionStatus === 'connecting'
  // Sync is on but not connected (and not mid-connect): show the Retry button
  // and tint the status line as a warning.
  const syncNeedsAttention = syncEnabled && !isConnecting && connectionStatus !== 'connected'

  const accountMenuContent = (
    <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      {/* Who is signed in, on the menu's 20px edge with the icons below; the account button already
          shows the avatar, so the header carries only what tells accounts apart. */}
      <div className="flex min-w-0 flex-col gap-0.5 px-5 pt-3 pb-1 text-left leading-tight">
        {displayName?.trim() && (
          <span className="truncate text-[length:var(--font-size-body)] font-medium">{displayName}</span>
        )}
        <span className="truncate text-[length:var(--font-size-sm)] text-muted-foreground">{displayEmail}</span>
      </div>

      <div className="h-px bg-border" />

      {/* Sync status, one quiet line. Turn on opens the sync switch in Settings while sync is off;
          Retry appears only while sync is on but not connected. The 20px inset matches the menu rows below
          (their list's px-2 plus each row's px-3), so the icons share one column. */}
      <div className="flex items-center gap-2 px-5 py-1">
        {stateIcon}
        <p
          className={cn(
            'min-w-0 flex-1 text-[length:var(--font-size-sm)] text-muted-foreground',
            syncNeedsAttention && 'text-warning',
          )}
        >
          {syncUnsupported
            ? i18n._(encryptedSyncUpgradeMessage)
            : syncStatusText(i18n, formatters, syncEnabled, connectionStatus, hasSynced, lastSyncedAt)}
        </p>
        {!syncEnabled && !syncUnsupported && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            onClick={() => void leaveMenuTo(() => openSettings(cloudSyncSettingsPath))}
          >
            <Trans>Turn on</Trans>
          </Button>
        )}
        {syncNeedsAttention && !syncUnsupported && (
          <Button
            variant="outline"
            size="sm"
            className="h-7 shrink-0 px-2.5 text-xs"
            disabled={isReconnecting}
            onClick={handleRetry}
          >
            {isReconnecting ? <Loader2 className="mr-1 size-3 animate-spin" /> : <RefreshCw className="mr-1 size-3" />}
            <Trans>Retry</Trans>
          </Button>
        )}
      </div>

      {showDownloadAppButton && (
        <>
          <div className="h-px bg-border" />

          <div className="flex flex-col gap-1 px-2">
            <AccountMenuItemButton
              icon={<Download className={iconSize} />}
              label={t`Download App`}
              onClick={() => openLink(getDownloadUrl())}
            />
          </div>
        </>
      )}

      {import.meta.env.DEV && (
        <>
          <div className="h-px bg-border" />

          <div className="flex flex-col gap-1 px-2">
            <AccountMenuItemButton
              icon={<Terminal className={iconSize} />}
              label={t`Dev Settings`}
              to="/settings/dev-settings"
              onNavigate={closeMenu}
            />
            <AccountMenuItemButton
              icon={<Terminal className={iconSize} />}
              label={t`Message Simulator`}
              to="/settings/message-simulator"
              onNavigate={closeMenu}
            />
          </div>
        </>
      )}

      <div className="h-px bg-border" />

      <div className="flex flex-col gap-1 px-2 pb-2">
        <AccountMenuItemButton
          icon={<LogOut className={iconSize} />}
          label={t`Log out`}
          onClick={() => handleMenuAction(() => setLogoutModalOpen(true))}
        />
      </div>
    </div>
  )

  /**
   * The footer's one account affordance: a spinner while the session loads,
   * a sign-in button when logged out, the account-menu trigger when logged
   * in. `collapsed` renders the icon-only circle for the desktop rail; the
   * default is the labeled pill.
   */
  const renderAccountControl = (collapsed = false) => {
    const iconOnly = collapsed || isMobile
    if (isPending) {
      return iconOnly ? (
        <div
          className={cn(
            'flex items-center justify-center rounded-full',
            isMobile ? 'size-[var(--touch-height-lg)] bg-sidebar-accent' : 'size-[var(--touch-height-default)]',
          )}
        >
          <Loader2 className={cn(iconSize, 'animate-spin text-muted-foreground')} />
        </div>
      ) : (
        <div className={cn(pillClassName(true), 'cursor-default hover:bg-transparent')}>
          <Loader2 className={cn(iconSize, 'shrink-0 animate-spin text-muted-foreground')} />
          <span className="truncate text-muted-foreground">
            <Trans>Loading…</Trans>
          </span>
        </div>
      )
    }
    const showLabel = !iconOnly && accountLabel.length > 0
    const controlClass = cn(
      collapsed ? collapsedButtonClass : showLabel ? accountRowClassName : pillClassName(false),
      isMobile && 'bg-sidebar-accent',
    )
    if (!user) {
      return (
        <button type="button" aria-label={t`Sign in`} className={controlClass} onClick={openSignInModal}>
          {stateIcon}
        </button>
      )
    }
    return (
      <ResponsivePopover
        open={menuOpen}
        onOpenChange={handleMenuOpenChange}
        title={t`Account menu`}
        mobileMenu={{ forceBackdrop: true }}
        desktopMenu={{
          side: 'top',
          sideOffset: 5,
          align: 'start',
          collisionPadding: 4,
          className: 'w-[17rem] p-0 rounded-2xl shadow-lg overflow-hidden',
          onOpenAutoFocus: (event) => event.preventDefault(),
        }}
        trigger={
          <button
            ref={accountTriggerRef}
            type="button"
            aria-label={t`Account menu`}
            className={cn(controlClass, collapsed && menuOpen && 'bg-sidebar-accent')}
          >
            {/* The expanded row reads avatar · name · sync state · chevron; the rail and the
                phone pill show the avatar alone, or the sync state when there is no initial. */}
            {initials ? <AccountAvatar initials={initials} className="size-7 text-xs" /> : stateIcon}
            {showLabel && (
              <>
                <span className="min-w-0 flex-1 truncate text-left">{accountLabel}</span>
                {stateIcon}
                <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
              </>
            )}
          </button>
        }
      >
        {accountMenuContent}
      </ResponsivePopover>
    )
  }

  // Three footer layouts, picked flat: desktop rail circle, mobile
  // pill + New Chat, desktop expanded pill.
  const footerControl = (() => {
    if (isDesktopCollapsed) {
      return <div className="flex flex-col items-center py-1">{renderAccountControl(true)}</div>
    }
    if (isMobile) {
      return (
        <div className="flex w-full min-w-0 items-center gap-1">
          <div className="min-w-0">{renderAccountControl()}</div>
          <Button type="button" size="lg" onClick={handleNewChat} className="ml-auto rounded-full">
            <MessageCirclePlus className={iconSize} />
            <span>
              <Trans>New Chat</Trans>
            </span>
          </Button>
        </div>
      )
    }
    return <div className="w-full min-w-0">{renderAccountControl()}</div>
  })()

  // Configuring the app is a first-class part of using it, so Settings and the admin console sit in
  // the sidebar itself, above the account button, rather than inside its menu. Minimal mode hides
  // Settings; admins keep the console in every mode.
  const showSettingsLink = !minimalMode && configLoaded
  const showAdminLink = configLoaded && isAdmin
  const configurationLinks = (showSettingsLink || showAdminLink) && (
    <SidebarMenu className={cn('pb-1', isDesktopCollapsed && 'items-center py-1')}>
      {showSettingsLink && (
        <SidebarMenuItem>
          <SidebarMenuButton
            onClick={() => leaveMenuTo(openSettings)}
            tooltip={navTooltip(t`Settings`, shortcutLabel(','))}
            className="cursor-pointer"
          >
            <Settings className="size-[var(--icon-size-default)]" />
            <span>
              <Trans>Settings</Trans>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
      {showAdminLink && (
        <SidebarMenuItem>
          <SidebarMenuButton
            onClick={() => leaveMenuTo(() => navigate('/admin'))}
            tooltip={t`Admin console`}
            className="cursor-pointer"
          >
            <ShieldCheck className="size-[var(--icon-size-default)]" />
            <span>
              <Trans>Admin console</Trans>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      )}
    </SidebarMenu>
  )

  // Minimal mode has no account or cloud control, and with it goes the dev menu;
  // the control also waits for `/config` so it never paints and then vanishes.
  // The mobile footer keeps its New Chat button, which nothing else on mobile offers.
  if (minimalMode || !configLoaded) {
    if (!isMobile) {
      if (!configurationLinks) {
        return null
      }
      return (
        <ShadcnSidebarFooter className={cn('relative !gap-0 bg-transparent', isDesktopCollapsed && '!p-0', className)}>
          {configurationLinks}
        </ShadcnSidebarFooter>
      )
    }
    return (
      <ShadcnSidebarFooter
        className={cn('relative !gap-0 bg-transparent z-10 pb-[var(--mobile-sidebar-footer-inset)]', className)}
      >
        <MobileSidebarScrim data-slot="mobile-sidebar-footer-scrim" edge="bottom" />
        {configurationLinks && <div className="relative z-10">{configurationLinks}</div>}
        <div className="relative z-10 flex w-full justify-end">
          <Button type="button" size="lg" onClick={handleNewChat} className="rounded-full">
            <MessageCirclePlus className={iconSize} />
            <span>
              <Trans>New Chat</Trans>
            </span>
          </Button>
        </div>
      </ShadcnSidebarFooter>
    )
  }

  return (
    <ShadcnSidebarFooter
      className={cn(
        'relative !gap-0 bg-transparent',
        isMobile && 'z-10 pb-[var(--mobile-sidebar-footer-inset)]',
        isDesktopCollapsed && '!p-0',
        className,
      )}
    >
      {isMobile && <MobileSidebarScrim data-slot="mobile-sidebar-footer-scrim" edge="bottom" />}
      {/* z-10 lifts the controls above the mobile footer scrim. */}
      <div className="relative z-10">
        {configurationLinks}
        {footerControl}
      </div>
      <LogoutModal open={logoutModalOpen} onOpenChange={setLogoutModalOpen} onCloseAutoFocus={restoreAccountFocus} />
    </ShadcnSidebarFooter>
  )
}
