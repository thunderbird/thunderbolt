/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Cloud,
  CloudAlert,
  CloudOff,
  Download,
  ExternalLink,
  Globe,
  Keyboard,
  LifeBuoy,
  Loader2,
  LogOut,
  MessageSquareHeart,
  MonitorSmartphone,
  RefreshCw,
  Settings,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { mobileCardMenuItemClass } from '@/components/ui/mobile-card-menu'
import { useIsMobile } from '@/hooks/use-mobile'
import { languageLabel, languageOptions } from '@/i18n/language-options'
import { useActiveLocale } from '@/i18n/use-active-locale'
import { cn } from '@/lib/utils'

import { isSignedIn, prototypeUser, type AccountState } from './user-menu-model'
import { UserAvatar } from './user-menu-trigger'

const iconSize = 'size-[var(--icon-size-default)] shrink-0'

type View = 'main' | 'language' | 'help'

type MenuRowProps = {
  icon: ReactNode
  label: ReactNode
  /** Right-aligned detail: a shortcut, the current value, or a chevron. */
  trailing?: ReactNode
  onClick?: () => void
  destructive?: boolean
}

const MenuRow = ({ icon, label, trailing, onClick, destructive = false }: MenuRowProps) => (
  <button
    type="button"
    onClick={onClick}
    className={cn(mobileCardMenuItemClass, 'py-2', destructive && 'text-destructive')}
  >
    {icon}
    <span className="min-w-0 flex-1 truncate">{label}</span>
    {trailing && <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">{trailing}</span>}
  </button>
)

const Separator = () => <div className="h-px bg-border" />

const Shortcut = ({ keys }: { keys: string }) => (
  <kbd className="font-sans text-xs tracking-wide text-muted-foreground">{keys}</kbd>
)

type UserMenuContentProps = {
  state: AccountState
  /** Closes the menu after an action. */
  onClose: () => void
  onSignIn: () => void
  /** Web builds offer the desktop app download. */
  showDownload?: boolean
}

/**
 * The account menu. One main view plus two nested views (Language, Help) that
 * replace it in place, so the same content works in the desktop popover and
 * the mobile drawer card without flyout submenus.
 */
export const UserMenuContent = ({ state, onClose, onSignIn, showDownload = false }: UserMenuContentProps) => {
  const [view, setView] = useState<View>('main')
  const { isMobile } = useIsMobile()
  const activeLocale = useActiveLocale()
  const [language, setLanguage] = useState<string>(activeLocale)

  if (view === 'language') {
    return (
      <div className="flex min-h-0 flex-col">
        <BackHeader label={<Trans>Language</Trans>} onBack={() => setView('main')} />
        <Separator />
        <div className="flex max-h-80 flex-col gap-0.5 overflow-y-auto p-2">
          {languageOptions.map((option) => (
            <MenuRow
              key={option.value}
              icon={<span className={iconSize} />}
              label={option.label}
              trailing={language === option.value ? <Check className="size-4 text-foreground" /> : undefined}
              onClick={() => setLanguage(option.value)}
            />
          ))}
        </div>
      </div>
    )
  }

  if (view === 'help') {
    return (
      <div className="flex min-h-0 flex-col">
        <BackHeader label={<Trans>Help & feedback</Trans>} onBack={() => setView('main')} />
        <Separator />
        <div className="flex flex-col gap-0.5 p-2">
          <MenuRow
            icon={<BookOpen className={iconSize} />}
            label={<Trans>Documentation</Trans>}
            trailing={<ExternalLink className="size-3.5" />}
            onClick={onClose}
          />
          <MenuRow
            icon={<Keyboard className={iconSize} />}
            label={<Trans>Keyboard shortcuts</Trans>}
            onClick={onClose}
          />
          <MenuRow
            icon={<MessageSquareHeart className={iconSize} />}
            label={<Trans>Send feedback</Trans>}
            onClick={onClose}
          />
        </div>
      </div>
    )
  }

  const signedIn = isSignedIn(state)
  const languageRow = (
    <MenuRow
      icon={<Globe className={iconSize} />}
      label={<Trans>Language</Trans>}
      trailing={
        <>
          {languageLabel(language)}
          <ChevronRight className="size-4" />
        </>
      }
      onClick={() => setView('language')}
    />
  )

  return (
    <div className="flex min-h-0 flex-col overflow-y-auto">
      {signedIn ? <SignedInHeader state={state} /> : <SignedOutHeader onSignIn={onSignIn} />}
      {signedIn && (
        <>
          <Separator />
          <SyncRow state={state} onOpenSettings={onClose} />
        </>
      )}
      <Separator />
      <div className="flex flex-col gap-0.5 p-2">
        <MenuRow
          icon={<Settings className={iconSize} />}
          label={<Trans>Settings</Trans>}
          trailing={isMobile ? undefined : <Shortcut keys="⌘ ," />}
          onClick={onClose}
        />
        {signedIn && (
          <MenuRow icon={<MonitorSmartphone className={iconSize} />} label={<Trans>Devices</Trans>} onClick={onClose} />
        )}
        {languageRow}
        <MenuRow
          icon={<LifeBuoy className={iconSize} />}
          label={<Trans>Help & feedback</Trans>}
          trailing={<ChevronRight className="size-4" />}
          onClick={() => setView('help')}
        />
      </div>
      {showDownload && (
        <>
          <Separator />
          <div className="flex flex-col gap-0.5 p-2">
            <MenuRow
              icon={<Download className={iconSize} />}
              label={<Trans>Download desktop app</Trans>}
              onClick={onClose}
            />
          </div>
        </>
      )}
      {signedIn && (
        <>
          <Separator />
          <div className="flex flex-col gap-0.5 p-2">
            <MenuRow icon={<LogOut className={iconSize} />} label={<Trans>Log out</Trans>} onClick={onClose} />
          </div>
        </>
      )}
    </div>
  )
}

const BackHeader = ({ label, onBack }: { label: ReactNode; onBack: () => void }) => {
  const { t } = useLingui()
  return (
    <div className="flex items-center gap-1 px-2 py-2">
      <Button variant="ghost" size="icon" aria-label={t`Back`} onClick={onBack} className="size-8 rounded-lg">
        <ChevronLeft className="size-4" />
      </Button>
      <span className="text-[length:var(--font-size-body)] font-medium">{label}</span>
    </div>
  )
}

const SignedInHeader = ({ state }: { state: AccountState }) => (
  <div className="flex items-center gap-3 px-3 pt-3 pb-2">
    <UserAvatar state={state} size="lg" />
    <div className="flex min-w-0 flex-col leading-tight">
      <span className="truncate text-[length:var(--font-size-body)] font-semibold">{prototypeUser.name}</span>
      <span className="truncate text-xs text-muted-foreground">{prototypeUser.email}</span>
    </div>
  </div>
)

const SignedOutHeader = ({ onSignIn }: { onSignIn: () => void }) => (
  <div className="flex flex-col gap-3 px-3 pt-3 pb-3">
    <div className="flex items-center gap-3">
      <UserAvatar state="signed-out" size="lg" />
      <div className="flex min-w-0 flex-col leading-tight">
        <span className="text-[length:var(--font-size-body)] font-semibold">
          <Trans>Not signed in</Trans>
        </span>
        <span className="text-xs text-muted-foreground">
          <Trans>Your chats stay on this device.</Trans>
        </span>
      </div>
    </div>
    <Button className="w-full" onClick={onSignIn}>
      <Trans>Sign in</Trans>
    </Button>
  </div>
)

/**
 * Sync as one row: what's happening, in words, and the way to change it. The
 * whole row opens the sync setting; offline adds an inline Retry.
 */
const SyncRow = ({ state, onOpenSettings }: { state: AccountState; onOpenSettings: () => void }) => {
  const { t } = useLingui()
  const [retrying, setRetrying] = useState(false)
  const status = (() => {
    if (state === 'synced') {
      return { icon: <Cloud className={cn(iconSize, 'text-success')} />, text: t`Synced 2 minutes ago`, tone: '' }
    }
    if (state === 'connecting') {
      return {
        icon: <Loader2 className={cn(iconSize, 'animate-spin text-muted-foreground')} />,
        text: t`Connecting…`,
        tone: '',
      }
    }
    if (state === 'offline') {
      return {
        icon: <CloudAlert className={cn(iconSize, 'text-warning')} />,
        text: t`Offline. Changes sync when you're back online.`,
        tone: 'text-warning',
      }
    }
    return {
      icon: <CloudOff className={cn(iconSize, 'text-muted-foreground')} />,
      text: t`Off. Turn on to use your chats on other devices.`,
      tone: '',
    }
  })()

  return (
    <div className="flex items-start gap-1 p-2">
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label={t`Cloud sync settings: ${status.text}`}
        className={cn(mobileCardMenuItemClass, 'items-start py-2')}
      >
        <span className="pt-0.5">{status.icon}</span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="font-medium">
            <Trans>Cloud sync</Trans>
          </span>
          <span className={cn('text-xs leading-snug text-muted-foreground', status.tone)}>{status.text}</span>
        </span>
        {state === 'sync-off' ? (
          <span className="shrink-0 self-center text-xs font-medium text-foreground">
            <Trans>Turn on</Trans>
          </span>
        ) : (
          state !== 'offline' && <ChevronRight className="size-4 shrink-0 self-center text-muted-foreground" />
        )}
      </button>
      {state === 'offline' && (
        <Button
          variant="outline"
          size="sm"
          className="mt-2 h-7 shrink-0 px-2.5 text-xs"
          disabled={retrying}
          onClick={() => setRetrying(true)}
        >
          {retrying ? <Loader2 className="mr-1 size-3 animate-spin" /> : <RefreshCw className="mr-1 size-3" />}
          <Trans>Retry</Trans>
        </Button>
      )}
    </div>
  )
}
