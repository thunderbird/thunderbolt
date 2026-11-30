/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Info } from 'lucide-react'
import { Suspense, use } from 'react'

import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { DetailActionsMenu, DetailEditDeleteMenuItems } from '@/components/settings/detail-actions-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { ViewerErrorBoundary } from '@/content-view/viewer-error-boundary'

/** The skill's text, or an Office skill's manual once its chunk loads; until then the nearest Suspense shows. */
const InstructionText = ({ instruction, officeManual }: { instruction: string; officeManual?: Promise<string> }) =>
  officeManual ? use(officeManual) : instruction

/**
 * Detail panel for a single skill. Pinning is managed from the chat composer
 * and enable/disable lives on the list row's switch; this view shows the
 * skill's content plus edit/delete controls when the skill is editable.
 */
export const SkillDetail = ({
  name,
  description,
  instruction,
  officeManual,
  readOnly,
  onEdit,
  onDelete,
  onClose,
}: {
  /** Display name (the human label). */
  name: string
  description: string
  instruction: string
  /** An Office skill's manual (see `officeSkillManual`), shown in place of its row's stub. */
  officeManual?: Promise<string>
  /** Why the skill can't be changed here, if it can't: it ships with the app, or the organization provides it. */
  readOnly: false | 'built-in' | 'organization'
  onEdit: () => void
  onDelete: () => void
  /** Close (X) — dismisses the desktop slide-in panel or the mobile overlay. */
  onClose: () => void
}) => {
  const { t } = useLingui()
  const readOnlySubtitles = {
    'built-in': t`Built-in skill · Read-only`,
    organization: t`From your organization · Read-only`,
  }
  const actionsMenu = !readOnly && (
    <DetailActionsMenu>
      <DetailEditDeleteMenuItems onEdit={onEdit} onDelete={onDelete} />
    </DetailActionsMenu>
  )

  return (
    <DetailPanel
      title={name}
      subtitle={readOnly ? readOnlySubtitles[readOnly] : undefined}
      actions={actionsMenu}
      onClose={onClose}
    >
      <div className="flex shrink-0 flex-col gap-2">
        <DetailSectionTitle>
          <Trans>Description</Trans>
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                role="img"
                aria-label={t`What is this for?`}
                className="inline-flex items-center text-muted-foreground hover:text-foreground"
              >
                <Info size={13} strokeWidth={1.75} />
              </span>
            </TooltipTrigger>
            <TooltipContent>
              <Trans>Helps the agent decide when to use this skill. Be specific about when it applies.</Trans>
            </TooltipContent>
          </Tooltip>
        </DetailSectionTitle>
        <p className="whitespace-pre-wrap break-words text-base leading-snug text-foreground">{description}</p>
      </div>

      <DetailDivider />

      <div className="flex flex-col gap-2">
        <DetailSectionTitle>
          <Trans>Instructions</Trans>
        </DetailSectionTitle>
        <div className="whitespace-pre-wrap break-words pb-1 text-base leading-snug text-foreground">
          {/* A manual that did not load leaves the stub; opening the skill again retries. */}
          <ViewerErrorBoundary key={name} fallback={instruction}>
            <Suspense fallback={<Skeleton className="h-5 w-2/3" />}>
              <InstructionText instruction={instruction} officeManual={officeManual} />
            </Suspense>
          </ViewerErrorBoundary>
        </div>
      </div>
    </DetailPanel>
  )
}
