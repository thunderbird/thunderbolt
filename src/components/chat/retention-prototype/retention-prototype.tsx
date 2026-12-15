/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ArrowUp, PanelRight } from 'lucide-react'
import { useState } from 'react'

import { Button, mutedIconButtonClass } from '@/components/ui/button'

import { ChatDetailsPanel } from './chat-details-panel'
import { ChatTitleMenu } from './chat-title-menu'
import { isLocked, type DefaultSource, type OrgPolicy, type Retention } from './retention-model'
import { RetentionModal } from './retention-modal'
import { RetentionNotice } from './retention-notice'
import type { RetentionPickerProps } from './retention-picker'
import { RetentionPopover } from './retention-popover'
import { useRetentionPrototypeState, type Notice } from './use-retention-prototype-state'

/**
 * Design prototype for per-chat retention. Every surface shares one picker and
 * one model; only where the control lives changes. Nothing is stored, synced,
 * or deleted.
 */

export type RetentionSurface = 'popover' | 'panel' | 'title' | 'modal'

export type RetentionPrototypeProps = {
  /**
   * Where the control lives: a header pill and popover, a details panel opened
   * from the header, the chat title's menu plus that panel, or the PRD's
   * bubble icon and modal.
   */
  surface?: RetentionSurface
  /** What the organization enforces. */
  policy?: OrgPolicy
  /** `project` starts the chat on the project's 30-day rule instead of the account's Keep. */
  defaultSource?: DefaultSource
  /** Open the surface on first paint. */
  startOpen?: boolean
}

export const RetentionPrototype = ({
  surface = 'popover',
  policy = 'none',
  defaultSource = 'account',
  startOpen = false,
}: RetentionPrototypeProps) => (
  <RetentionPrototypeScreen
    key={`${surface}:${policy}:${defaultSource}:${startOpen}`}
    surface={surface}
    policy={policy}
    defaultSource={defaultSource}
    startOpen={startOpen}
  />
)

const defaultFor = (source: DefaultSource): Retention => (source === 'project' ? '30d' : 'keep')

const RetentionPrototypeScreen = ({ surface, policy, defaultSource, startOpen }: Required<RetentionPrototypeProps>) => {
  const defaultRetention = defaultFor(defaultSource)
  const state = useRetentionPrototypeState({ policy, defaultSource, defaultRetention, startOpen })
  const { t } = useLingui()
  const [open, setOpen] = useState(startOpen)
  const [name, setName] = useState(() => t`Lisbon trip`)
  const usesPanel = surface === 'panel' || surface === 'title'

  // The modal commits on Save; every other surface edits live and records on close.
  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (surface === 'modal') {
      return
    }
    if (next) {
      state.open()
      return
    }
    state.close()
  }

  const picker: RetentionPickerProps = {
    value: state.retention,
    lastDuration: state.lastDuration,
    policy,
    defaultSource,
    defaultRetention,
    onChoose: state.choose,
  }

  const latestId = state.notices.at(-1)?.id
  const canChange = !isLocked(policy)
  const noticeFor = (notice: Notice) => (
    <RetentionNotice
      key={notice.id}
      retention={notice.retention}
      cause={notice.cause}
      onChange={canChange && notice.id === latestId ? () => changeOpen(true) : undefined}
    />
  )

  return (
    <div className="flex h-screen overflow-hidden bg-background text-foreground">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-[var(--touch-height-xl)] shrink-0 items-center justify-between gap-3 px-3">
          {surface === 'title' ? (
            <ChatTitleMenu name={name} retention={state.retention} onOpenRetention={() => changeOpen(true)} />
          ) : (
            <h1 className="truncate px-2 text-[length:var(--font-size-body)] font-medium">{name}</h1>
          )}
          {surface === 'popover' && <RetentionPopover open={open} onOpenChange={changeOpen} picker={picker} />}
          {surface === 'modal' && (
            <RetentionModal open={open} onOpenChange={changeOpen} picker={picker} onSave={state.commit} />
          )}
          {usesPanel && <PanelToggle open={open} onToggle={() => changeOpen(!open)} />}
        </header>
        <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[696px] flex-1 flex-col gap-6 px-4 py-6">
            {state.notices.filter((notice) => notice.cause !== 'change').map(noticeFor)}
            <p className="ml-auto max-w-3/4 rounded-2xl bg-accent px-4 py-2.5 text-[length:var(--font-size-body)] dark:bg-secondary/60">
              <Trans>What should we do on the first morning?</Trans>
            </p>
            <p className="text-[length:var(--font-size-body)] leading-relaxed">
              <Trans>Start at the miradouro above Alfama, then walk down before the cruise crowds arrive.</Trans>
            </p>
            {state.notices.filter((notice) => notice.cause === 'change').map(noticeFor)}
          </div>
        </main>
        <PrototypeComposer incognito={state.retention === 'incognito'} />
      </div>
      {usesPanel && (
        <ChatDetailsPanel
          open={open}
          name={name}
          onRename={setName}
          onClose={() => changeOpen(false)}
          picker={picker}
          variant={surface === 'panel' ? 'actions' : 'session'}
        />
      )}
    </div>
  )
}

const PanelToggle = ({ open, onToggle }: { open: boolean; onToggle: () => void }) => {
  const { t } = useLingui()
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={t`Chat details`}
      aria-expanded={open}
      data-state={open ? 'open' : 'closed'}
      onClick={onToggle}
      className={mutedIconButtonClass}
    >
      <PanelRight />
    </Button>
  )
}

/** Static stand-in for the composer so the screen reads as a chat; incognito changes its placeholder. */
const PrototypeComposer = ({ incognito }: { incognito: boolean }) => {
  const { t } = useLingui()
  return (
    <div className="mx-auto w-full max-w-[696px] shrink-0 px-4 pb-4">
      <div className="flex items-end gap-2 composer-surface rounded-3xl border border-transparent p-2 shadow-glow dark:shadow-none">
        <p className="flex-1 px-2 py-2 text-[length:var(--font-size-body)] text-muted-foreground">
          {incognito ? t`Message in incognito` : t`Reply to Thunderbolt`}
        </p>
        <span
          aria-hidden="true"
          className="flex size-[var(--touch-height-control)] items-center justify-center rounded-[var(--radius-control)] bg-muted text-muted-foreground"
        >
          <ArrowUp className="size-[var(--icon-size-default)]" />
        </span>
      </div>
    </div>
  )
}
