/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Plural, Trans, useLingui } from '@lingui/react/macro'
import {
  Download,
  FileArchive,
  FileImage,
  FileText,
  FileType,
  FolderInput,
  Globe,
  Trash2,
  type LucideIcon,
} from 'lucide-react'
import { useState, type ReactNode } from 'react'

import { DetailDivider, DetailPanel, DetailPanelSurface, DetailSectionTitle } from '@/components/detail-panel'
import { Button, mutedIconButtonClass } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { GradientCheck } from '@/components/ui/gradient-check'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useFormatters } from '@/i18n/use-formatters'
import { cn } from '@/lib/utils'

import { EditableTitle } from './editable-title'
import { retentionTitle } from './retention-copy'
import { prototypeAnchor } from './retention-model'
import { RetentionPicker, type RetentionPickerProps } from './retention-picker'

type ChatDetailsPanelProps = {
  open: boolean
  onClose: () => void
  name: string
  onRename: (name: string) => void
  picker: RetentionPickerProps
  /**
   * `actions`: Move and Export sit in the header and Delete at the bottom.
   * `session`: the title menu owns those actions, so the panel shows uploads and searches instead.
   */
  variant: 'actions' | 'session'
}

/**
 * Slide-in details for one chat. The chat's name is the panel title and is
 * edited in place; frequent, harmless actions live in the header; Delete
 * sits alone at the bottom and asks first.
 */
export const ChatDetailsPanel = ({ open, onClose, name, onRename, picker, variant }: ChatDetailsPanelProps) => {
  const { t, i18n } = useLingui()
  const formatters = useFormatters()
  const started = formatters.date(prototypeAnchor)

  return (
    <DetailPanelSurface open={open} onClose={onClose}>
      <DetailPanel
        title={name}
        titleContent={<EditableTitle value={name} onRename={onRename} />}
        subtitle={t`Started ${started}`}
        actions={variant === 'actions' ? <HeaderActions /> : undefined}
        onClose={onClose}
      >
        <section className="flex flex-col gap-2">
          <DetailSectionTitle>
            <Trans>Summary so far</Trans>
          </DetailSectionTitle>
          <p className="text-sm leading-snug">
            <Trans>A first morning in Alfama, before the cruise crowds.</Trans>
          </p>
        </section>
        <DetailDivider />
        <section className="flex flex-col gap-2">
          <RetentionPicker
            {...picker}
            size="roomy"
            heading={<DetailSectionTitle>{i18n._(retentionTitle)}</DetailSectionTitle>}
          />
        </section>
        <DetailDivider />
        <section className="flex flex-col gap-2.5">
          <DetailSectionTitle>
            <Trans>In this session</Trans>
          </DetailSectionTitle>
          {variant === 'session' && (
            <>
              <StatRow icon={FileImage} label={t`Uploads`} value={t`alfama-morning.jpg`} />
              <StatRow
                icon={Globe}
                label={t`Web searches`}
                value={<Plural value={2} one="# search" other="# searches" />}
              />
            </>
          )}
          <StatRow label={t`Tokens spent`} value={formatters.compactNumber(12400)} numeric />
          <StatRow label={t`Generated artifacts`} value={formatters.compactNumber(2)} numeric />
          <StatRow label={t`Shared documents`} value={t`None yet`} muted />
        </section>
        {variant === 'actions' && (
          // mt-auto pins the danger zone to the bottom of the panel, however short the content above.
          <div className="mt-auto flex flex-col gap-5">
            <DetailDivider />
            <DeleteChat name={name} />
          </div>
        )}
      </DetailPanel>
    </DetailPanelSurface>
  )
}

type ProjectId = 'none' | 'lisbon' | 'work'

/** Move and Export as icon buttons beside Close, each with a tooltip for its name. */
const HeaderActions = () => {
  const { t } = useLingui()
  const [project, setProject] = useState<ProjectId>('none')
  const projects: readonly { id: ProjectId; label: string }[] = [
    { id: 'lisbon', label: t`Lisbon` },
    { id: 'work', label: t`Work` },
  ]

  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={t`Move to project`} className={mutedIconButtonClass}>
                <FolderInput />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t`Move to project`}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="min-w-48">
          <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
            <Trans>Move to project</Trans>
          </DropdownMenuLabel>
          {projects.map((choice) => (
            <DropdownMenuItem key={choice.id} onSelect={() => setProject(choice.id)}>
              {choice.label}
              {project === choice.id && <GradientCheck className="ml-auto size-4" />}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={project === 'none'} onSelect={() => setProject('none')}>
            <Trans>Remove from project</Trans>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ExportMenu />
    </>
  )
}

type ExportFormat = { id: string; icon: LucideIcon; label: string; description: string; extension: string }

/**
 * Export as a menu of formats. The Thunderbolt file is the app's existing
 * re-importable export (a .zip when files are included); Markdown and PDF
 * are proposals for reading and sharing outside the app.
 */
const ExportMenu = () => {
  const { t } = useLingui()
  const formats: readonly ExportFormat[] = [
    {
      id: 'thunderbolt',
      icon: FileArchive,
      label: t`Thunderbolt file`,
      description: t`Import it again later, with or without files.`,
      extension: '.json',
    },
    {
      id: 'markdown',
      icon: FileText,
      label: t`Markdown`,
      description: t`Plain text for notes and docs.`,
      extension: '.md',
    },
    {
      id: 'pdf',
      icon: FileType,
      label: t`PDF`,
      description: t`A formatted copy to share or print.`,
      extension: '.pdf',
    },
  ]

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label={t`Export session`} className={mutedIconButtonClass}>
              <Download />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t`Export session`}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">
          <Trans>Export as</Trans>
        </DropdownMenuLabel>
        {formats.map((format) => (
          <DropdownMenuItem key={format.id} className="items-start gap-3 py-2">
            <format.icon className="mt-0.5 text-muted-foreground" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-baseline justify-between gap-2">
                {format.label}
                <span className="text-[length:var(--font-size-xs)] text-muted-foreground">{format.extension}</span>
              </span>
              <span className="text-[length:var(--font-size-xs)] leading-snug text-muted-foreground">
                {format.description}
              </span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The one destructive action, set apart at the bottom in red and confirmed before it runs. */
const DeleteChat = ({ name }: { name: string }) => {
  const { t } = useLingui()
  const [confirming, setConfirming] = useState(false)

  return (
    <>
      <Button
        variant="ghost"
        onClick={() => setConfirming(true)}
        className="-mx-2 w-fit gap-2 px-2 font-normal text-destructive hover:bg-destructive/10 hover:text-destructive"
      >
        <Trash2 aria-hidden="true" className="size-4" />
        <Trans>Delete session</Trans>
      </Button>
      <ConfirmActionDialog
        open={confirming}
        title={t`Delete “${name}”?`}
        description={t`It is removed from your account and every synced device. This can’t be undone.`}
        confirmLabel={t`Delete`}
        onConfirm={() => setConfirming(false)}
        onCancel={() => setConfirming(false)}
      />
    </>
  )
}

const StatRow = ({
  icon: Icon,
  label,
  value,
  numeric = false,
  muted = false,
}: {
  icon?: LucideIcon
  label: string
  value: ReactNode
  numeric?: boolean
  muted?: boolean
}) => (
  <div className="flex items-baseline justify-between gap-4 text-sm">
    <span className="flex items-center gap-2">
      {Icon && <Icon aria-hidden="true" className="size-4 self-center text-muted-foreground" />}
      {label}
    </span>
    <span className={cn('truncate', numeric && 'tabular-nums', muted && 'text-muted-foreground')}>{value}</span>
  </div>
)
