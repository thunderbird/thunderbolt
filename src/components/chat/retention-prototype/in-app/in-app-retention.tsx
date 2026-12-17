/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation } from '@tanstack/react-query'
import { Bookmark, Cloud, LogOut, MessageCircleDashed, X } from 'lucide-react'
import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useBlocker, useLocation, useNavigate } from 'react-router'

import { deleteChat } from '@/chats/delete-chats'
import { useChatStore } from '@/chats/chat-store'
import { Button } from '@/components/ui/button'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { useDatabase } from '@/contexts'

import { IncognitoFrame } from '../incognito-look'
import { incognitoNewOnlyHint, kindCopy } from '../retention-copy'
import { isDuration, type Retention } from '../retention-model'
import { RetentionNotice } from '../retention-notice'
import { RetentionPopover } from '../retention-popover'
import { useRetentionLabels } from '../use-retention-labels'
import {
  useIncognitoEntry,
  useRetentionPrototypeEnabled,
  useRetentionPrototypeFlags,
} from './retention-prototype-flags'
import {
  useIncognitoSessionIds,
  useSessionNotices,
  useSessionRetention,
  useSessionRetentionStore,
} from './session-retention-store'

/**
 * The retention prototype mounted in the real app (dev builds, Dev Settings →
 * Retention prototype). Each piece renders nothing while the switch is off, so
 * the host components stay unchanged in every other build and session.
 */

/**
 * A session with no messages yet: a new chat stays on /chats/new until the
 * first send moves it to its own URL. Incognito can only start here, like
 * Claude's and ChatGPT's: once a session is saved and synced, "not saved"
 * would be a promise the app can no longer keep.
 */
const useIsEmptySession = () => useLocation().pathname === '/chats/new'

/**
 * Header slot: the icon-only retention control, plus a "Go incognito" button on
 * a new session when that entry is chosen in Dev Settings. Once a session has
 * messages, Incognito is unavailable (Auto-delete covers removing it). While incognito,
 * choosing Keep or Auto-delete saves the session and brings the app back, after
 * a confirmation once it has messages (saving can't be taken back);
 * "Leave and discard" ends it (after the guard confirms).
 */
export const InAppRetentionHeader = ({ sessionId }: { sessionId: string | null | undefined }) => {
  const enabled = useRetentionPrototypeEnabled()
  const navigate = useNavigate()
  const { retention, lastDuration } = useSessionRetention(sessionId)
  const choose = useSessionRetentionStore((state) => state.choose)
  const addNotice = useSessionRetentionStore((state) => state.addNotice)
  const [open, setOpen] = useState(false)
  // A save out of an incognito session with messages, waiting on the confirmation.
  const [pendingSave, setPendingSave] = useState<Retention | null>(null)
  const openedWith = useRef<Retention | null>(null)
  const isEmpty = useIsEmptySession()
  const incognito = retention === 'incognito'
  const entry = useIncognitoEntry()

  if (!enabled || !sessionId) {
    return null
  }

  // Choices apply live; the transcript records the outcome once the popover closes.
  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (next) {
      openedWith.current = retention
      return
    }
    const current = useSessionRetentionStore.getState().bySession[sessionId]?.retention ?? 'keep'
    // An empty session has no transcript to record a change in.
    if (!isEmpty && openedWith.current !== null && openedWith.current !== current) {
      addNotice(sessionId, current)
    }
    openedWith.current = null
  }

  return (
    <div className="flex items-center gap-1">
      {entry === 'button' && isEmpty && !incognito && (
        <GoIncognitoButton onClick={() => choose(sessionId, 'incognito')} />
      )}
      <RetentionPopover
        open={open}
        onOpenChange={onOpenChange}
        picker={{
          value: retention,
          lastDuration,
          policy: 'none',
          defaultSource: 'account',
          defaultRetention: 'keep',
          onChoose: (value) => {
            // Once there are messages, leaving incognito puts them in history and on every device: ask first.
            if (incognito && !isEmpty && value !== 'incognito') {
              onOpenChange(false)
              setPendingSave(value)
              return
            }
            choose(sessionId, value)
          },
          unavailable: !isEmpty && !incognito ? { incognito: incognitoNewOnlyHint } : undefined,
        }}
        footer={
          incognito &&
          !isEmpty && (
            <LeaveAndDiscardButton
              onClick={() => {
                onOpenChange(false)
                void navigate('/chats/new')
              }}
            />
          )
        }
      />
      <SaveIncognitoDialog
        retention={pendingSave}
        onConfirm={(value) => {
          setPendingSave(null)
          choose(sessionId, value)
          addNotice(sessionId, value)
        }}
        onCancel={() => setPendingSave(null)}
      />
    </div>
  )
}

/**
 * Confirms saving an incognito session that already has messages, as Keep or
 * Auto-delete, spelling out what changes: it joins history and syncs, and for
 * Auto-delete, when it goes.
 */
const SaveIncognitoDialog = ({
  retention,
  onConfirm,
  onCancel,
}: {
  retention: Retention | null
  onConfirm: (retention: Retention) => void
  onCancel: () => void
}) => {
  const { t } = useLingui()
  const labels = useRetentionLabels()
  const autoDelete = retention !== null && isDuration(retention)
  const date = autoDelete ? labels.deletesOn(retention) : ''
  return (
    <ConfirmActionDialog
      open={retention !== null}
      title={autoDelete ? t`Save with auto-delete?` : t`Save session?`}
      description={
        autoDelete
          ? t`It will appear in your history and sync to your devices until it's deleted everywhere on ${date}.`
          : t`It will appear in your history and sync to your devices, like any other session.`
      }
      confirmLabel={t`Save`}
      confirmVariant="default"
      onConfirm={() => retention && onConfirm(retention)}
      onCancel={onCancel}
    />
  )
}

/** The "Go incognito" entry: a labelled button beside the retention menu on a new session. */
const GoIncognitoButton = ({ onClick }: { onClick: () => void }) => (
  <Button variant="ghost" size="sm" className="gap-1.5 rounded-full text-muted-foreground" onClick={onClick}>
    <MessageCircleDashed aria-hidden="true" />
    <Trans>Go incognito</Trans>
  </Button>
)

const LeaveAndDiscardButton = ({ onClick }: { onClick: () => void }) => (
  <>
    <div className="-mx-1.5 my-1.5 h-px bg-border max-md:mx-0" />
    <Button variant="ghost" className="justify-start gap-2 text-destructive hover:text-destructive" onClick={onClick}>
      <LogOut aria-hidden="true" />
      <Trans>Leave and discard…</Trans>
    </Button>
  </>
)

/** Whether a session is incognito under the prototype. */
export const useInAppIncognito = (sessionId: string | null | undefined): { incognito: boolean } => {
  const enabled = useRetentionPrototypeEnabled()
  const { retention } = useSessionRetention(sessionId)
  return { incognito: enabled && retention === 'incognito' }
}

/**
 * The current chat session while it is incognito under the prototype, or null.
 * The frame wraps the pane and leaving the chat asks first.
 */
export const useIncognitoSession = (): string | null => {
  const isChatRoute = useLocation().pathname.startsWith('/chats')
  const sessionId = useChatStore((state) => state.sessions.get(state.currentSessionId ?? '')?.id)
  const { incognito } = useInAppIncognito(sessionId)
  return isChatRoute && incognito && sessionId ? sessionId : null
}

/**
 * The incognito session when it also runs as a focus mode (the sidebar steps
 * aside), or null. Dev Settings can keep the sidebar instead, like ChatGPT.
 */
export const useIncognitoFocusSession = (): string | null => {
  const sessionId = useIncognitoSession()
  const sidebar = useRetentionPrototypeFlags((state) => state.sidebar)
  return sidebar === 'hidden' ? sessionId : null
}

/**
 * Drops incognito sessions from a list of chats: they stay out of history
 * until saved. Returns the list untouched while the prototype is off.
 */
export const useWithoutIncognito = <T extends { id: string }>(threads: T[]): T[] => {
  const enabled = useRetentionPrototypeEnabled()
  const incognitoIds = useIncognitoSessionIds()
  return useMemo(
    () => (enabled && incognitoIds.size > 0 ? threads.filter((thread) => !incognitoIds.has(thread.id)) : threads),
    [enabled, incognitoIds, threads],
  )
}

/**
 * Frames the whole content pane (header included) while the current session is
 * incognito: Claude's inset card under an "Incognito session" strip, or, in the
 * badge look, an even border with {@link InAppIncognitoBadge} in the header.
 */
export const InAppIncognitoFrame = ({ className, children }: { className?: string; children: ReactNode }) => {
  const sessionId = useIncognitoSession()
  const strip = useRetentionPrototypeFlags((state) => state.look) === 'strip'
  return (
    <IncognitoFrame
      active={sessionId !== null}
      strip={strip}
      action={sessionId && strip && <IncognitoStripAction sessionId={sessionId} />}
      className={className}
    >
      {children}
      {sessionId && <IncognitoLeaveGuard sessionId={sessionId} />}
    </IncognitoFrame>
  )
}

/**
 * The badge look's marker: an "Incognito" pill at the start of the chat header,
 * in the frame's colour so the two read as one treatment. Display only; the
 * retention bubble is where incognito turns on and off.
 */
export const InAppIncognitoBadge = () => {
  const sessionId = useIncognitoSession()
  const look = useRetentionPrototypeFlags((state) => state.look)
  if (!sessionId || look !== 'badge') {
    return null
  }
  return (
    <span className="flex h-7 shrink-0 animate-in items-center gap-1.5 rounded-full bg-foreground px-2.5 text-[length:var(--font-size-sm)] font-medium text-background fade-in-0 zoom-in-95">
      <MessageCircleDashed aria-hidden="true" className="size-3.5" />
      <Trans>Incognito</Trans>
    </span>
  )
}

/**
 * The strip's ways out. The X mirrors however incognito was turned on: on a new
 * session it simply turns incognito off, and once there are messages it leaves,
 * which the leave guard confirms before discarding. "Save session" (ChatGPT's
 * "Save chat") is the other exit: from then on it is an ordinary session.
 */
const IncognitoStripAction = ({ sessionId }: { sessionId: string }) => {
  const { t } = useLingui()
  const navigate = useNavigate()
  const isEmpty = useIsEmptySession()
  const choose = useSessionRetentionStore((state) => state.choose)
  const addNotice = useSessionRetentionStore((state) => state.addNotice)
  const [confirming, setConfirming] = useState(false)
  const closeLabel = isEmpty ? t`Turn off incognito` : t`Leave incognito session`

  return (
    <>
      {!isEmpty && (
        <Button
          variant="ghost"
          className="h-7 gap-1.5 rounded-full bg-background px-3 text-[length:var(--font-size-sm)] text-foreground hover:bg-background/85 hover:text-foreground"
          onClick={() => setConfirming(true)}
        >
          <Bookmark aria-hidden="true" />
          <Trans>Save session</Trans>
        </Button>
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-label={closeLabel}
            className="size-7 rounded-full text-background hover:bg-background/15 hover:text-background"
            onClick={() => (isEmpty ? choose(sessionId, 'keep') : void navigate('/chats/new'))}
          >
            <X aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{closeLabel}</TooltipContent>
      </Tooltip>
      <ConfirmActionDialog
        open={confirming}
        title={t`Save session?`}
        description={t`It will appear in your history and sync to your devices, like any other session.`}
        confirmLabel={t`Save`}
        confirmVariant="default"
        onConfirm={() => {
          setConfirming(false)
          choose(sessionId, 'keep')
          addNotice(sessionId, 'keep')
        }}
        onCancel={() => setConfirming(false)}
      />
    </>
  )
}

/**
 * Holds every navigation out of an incognito session (new chat, search, history
 * arrows, links) behind a confirmation. An incognito session is in no list, so
 * leaving is final: confirming deletes the chat and lets the navigation through.
 */
const IncognitoLeaveGuard = ({ sessionId }: { sessionId: string }) => {
  const { t } = useLingui()
  const db = useDatabase()
  const forget = useSessionRetentionStore((state) => state.forget)
  // The first message moves a new chat from /chats/new to its own URL; that is the same session.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      // Nothing is lost leaving a session that never got a message.
      currentLocation.pathname !== '/chats/new' &&
      currentLocation.pathname !== nextLocation.pathname &&
      nextLocation.pathname !== `/chats/${sessionId}`,
  )
  const discard = useMutation({
    mutationFn: () => deleteChat(db, sessionId),
    onSuccess: () => {
      forget(sessionId)
      blocker.proceed?.()
    },
  })
  return (
    <ConfirmActionDialog
      open={blocker.state === 'blocked'}
      title={t`Leave incognito session?`}
      description={t`This session isn't saved anywhere. Leaving discards it for good.`}
      confirmLabel={t`Discard and leave`}
      cancelLabel={t`Stay`}
      isPending={discard.isPending}
      onConfirm={() => discard.mutate()}
      onCancel={() => blocker.reset?.()}
    />
  )
}

/** Transcript lines recording each retention change in this session. */
export const InAppRetentionNotices = ({ sessionId }: { sessionId: string | null | undefined }) => {
  const enabled = useRetentionPrototypeEnabled()
  const notices = useSessionNotices(sessionId)
  if (!enabled || notices.length === 0) {
    return null
  }
  return (
    <div className="flex flex-col gap-4 py-4">
      {notices.map((notice) => (
        <RetentionNotice key={notice.id} retention={notice.retention} cause="change" />
      ))}
    </div>
  )
}

/**
 * Sidebar marker for a session that deletes itself: the same timer as the
 * header control, with the deletion date on hover. Kept and incognito sessions
 * show nothing (incognito ones are never listed while open).
 */
export const InAppRetentionBadge = ({ threadId }: { threadId: string }) => {
  const enabled = useRetentionPrototypeEnabled()
  const { retention } = useSessionRetention(threadId)
  const labels = useRetentionLabels()
  if (!enabled || !isDuration(retention)) {
    return null
  }
  const Icon = kindCopy.auto.icon
  const label = labels.tooltip(retention)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label} className="flex shrink-0 text-muted-foreground">
          <Icon className="size-[var(--icon-size-sm)]" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * The empty-session greeting while incognito, in place of the time-of-day
 * greeting: Claude's "You're incognito" with a line on what that means.
 */
export const InAppIncognitoGreeting = () => (
  <div className="flex max-w-md flex-col items-center gap-3 text-center">
    <div className="flex items-center gap-3">
      <MessageCircleDashed aria-hidden="true" className="size-8 text-muted-foreground" />
      <span className="font-heading text-3xl font-medium">
        <Trans>You’re incognito</Trans>
      </span>
    </div>
    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
      <Trans>
        Incognito sessions aren’t saved or synced, and stay out of your history and search. Save one anytime to keep it.
      </Trans>
    </p>
  </div>
)

const modeItem =
  'h-7 gap-1.5 rounded-full first:rounded-full last:rounded-full px-3 text-[length:var(--font-size-sm)] text-muted-foreground hover:bg-transparent hover:text-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm'

/**
 * The composer's Saved / Incognito switch on a new session: the one place a
 * session can go incognito, before its first message. The composer drops it
 * once the session starts. "Saved" also covers Auto-delete chosen in the header,
 * since that session is still saved until it expires.
 */
export const InAppSessionModeSwitch = ({ sessionId }: { sessionId: string | null | undefined }) => {
  const { t } = useLingui()
  const enabled = useRetentionPrototypeEnabled()
  const entry = useIncognitoEntry()
  const { retention } = useSessionRetention(sessionId)
  const choose = useSessionRetentionStore((state) => state.choose)
  if (!enabled || entry !== 'switch' || !sessionId) {
    return null
  }
  const incognito = retention === 'incognito'
  return (
    <ToggleGroup
      type="single"
      aria-label={t`Session type`}
      value={incognito ? 'incognito' : 'saved'}
      onValueChange={(value) => {
        if (value === 'incognito' && !incognito) {
          choose(sessionId, 'incognito')
        }
        if (value === 'saved' && incognito) {
          choose(sessionId, 'keep')
        }
      }}
      className="shrink-0 rounded-full bg-muted p-0.5"
    >
      <ToggleGroupItem value="saved" className={modeItem}>
        <Cloud aria-hidden="true" />
        <Trans>Saved</Trans>
      </ToggleGroupItem>
      <ToggleGroupItem value="incognito" className={modeItem}>
        <MessageCircleDashed aria-hidden="true" />
        <Trans>Incognito</Trans>
      </ToggleGroupItem>
    </ToggleGroup>
  )
}
