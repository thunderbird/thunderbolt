/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { ChevronDown, Download, FolderInput, Layers, Pencil, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'

import logoSrc from '@/assets/logo.svg'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { GradientCheck } from '@/components/ui/gradient-check'
import { cn } from '@/lib/utils'

import { kindCopy, retentionTitle } from './retention-copy'
import { kindOf, type Retention } from './retention-model'
import { useRetentionLabels } from './use-retention-labels'

type AgentId = 'thunderbolt' | 'rag'

type ChatTitleMenuProps = {
  name: string
  retention: Retention
  /** Opens the details panel, where retention is edited. */
  onOpenRetention: () => void
}

/**
 * The chat title doubles as the chat's menu: agent, retention, then the
 * sidebar's chat actions. Retention is listed with its current value so the
 * state is visible without a dedicated header control.
 */
export const ChatTitleMenu = ({ name, retention, onOpenRetention }: ChatTitleMenuProps) => {
  const { t, i18n } = useLingui()
  const labels = useRetentionLabels()
  const [open, setOpen] = useState(false)
  const [agent, setAgent] = useState<AgentId>('thunderbolt')
  const RetentionIcon = kindCopy[kindOf(retention)].icon
  const agents: readonly { id: AgentId; label: string }[] = [
    { id: 'thunderbolt', label: t`Thunderbolt` },
    { id: 'rag', label: t`RAG Chat` },
  ]

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-[var(--touch-height-sm)] max-w-[50vw] cursor-pointer items-center gap-1.5 rounded-xl px-3 text-[length:var(--font-size-body)] font-medium hover:bg-muted data-[state=open]:bg-muted"
        >
          <span className="truncate">{name}</span>
          {retention !== 'keep' && (
            <RetentionIcon aria-hidden="true" className="size-[var(--icon-size-sm)] shrink-0 text-muted-foreground" />
          )}
          <ChevronDown
            aria-hidden="true"
            className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
          <Trans>Agent</Trans>
        </DropdownMenuLabel>
        {agents.map((choice) => (
          <DropdownMenuItem key={choice.id} onSelect={() => setAgent(choice.id)}>
            {choice.id === 'thunderbolt' ? (
              <img src={logoSrc} alt="" width={16} height={16} className="size-4" />
            ) : (
              <Layers />
            )}
            {choice.label}
            {agent === choice.id && <GradientCheck className="ml-auto size-4" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem className="text-muted-foreground">
          <Plus />
          <Trans>Add agent</Trans>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onOpenRetention}>
          <RetentionIcon />
          {i18n._(retentionTitle)}
          <span className="ml-auto pl-4 text-[length:var(--font-size-xs)] text-muted-foreground">
            {labels.summary(retention)}
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem>
          <Pencil />
          <Trans>Rename</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem>
          <FolderInput />
          <Trans>Move</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem>
          <Download />
          <Trans>Export</Trans>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive">
          <Trash2 />
          <Trans>Delete</Trans>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
