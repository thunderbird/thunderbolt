/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Trash2 } from 'lucide-react'
import { useRef } from 'react'
import { DetailPanel, DetailPanelSurface } from '@/components/detail-panel'
import { DetailActionsMenu } from '@/components/settings/detail-actions-menu'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { SkillsList } from '@/skills/skills-list'
import { InlineError } from '../../components/inline-error'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { OrgSkillEditor } from './org-skill-editor'
import { useOrgSkillsPageState } from './use-org-skills-page-state'

/** The skills the built-in agent loads for every member, on the member Skills page's own list and form. */
export const OrgSkillsPage = () => {
  const { t } = useLingui()
  const { page, list, skills, selected, isEnabled, toggleEnabled, pageError, save, remove, removingName } =
    useOrgSkillsPageState()
  const currentId = useRef(page.selectedId)
  currentId.current = page.selectedId
  const editorId = page.selectedId
  const open = page.selectedId === 'new' || !!selected
  return (
    <div className="relative flex h-full">
      <div className="min-w-0 flex-1 overflow-hidden">
        <SkillsList
          skills={skills}
          activeSkillId={selected?.id ?? null}
          isEnabled={isEnabled}
          onToggleEnabled={toggleEnabled}
          onCreate={() => page.requestSelect('new')}
          onSelectSkill={page.requestSelect}
          onEditSkill={page.requestSelect}
          onDeleteSkill={(removeId) => page.patch({ removeId })}
          isLoaded={list.data !== undefined}
          emptyDescription={null}
          intro={
            <>
              {list.isLoading && <ListSkeleton />}
              {list.error && !list.data ? (
                <ListErrorState error={list.error} onRetry={() => void list.refetch()} />
              ) : (
                <InlineError error={list.error ?? pageError} />
              )}
            </>
          }
        />
      </div>
      <DetailPanelSurface open={open} onClose={page.close}>
        {open && (
          <DetailPanel
            title={selected ? t`Edit Skill` : t`Create Skill`}
            onClose={page.close}
            actions={
              selected && (
                <DetailActionsMenu>
                  <DropdownMenuItem onClick={() => page.patch({ removeId: selected.id })}>
                    <Trash2 />
                    <Trans>Remove skill</Trans>
                  </DropdownMenuItem>
                </DetailActionsMenu>
              )
            }
          >
            <OrgSkillEditor
              key={page.selectedId}
              skill={selected}
              onSave={save}
              onClose={page.close}
              onSaved={() => {
                // A save that finishes after the admin moved to another skill must not close that one.
                if (currentId.current === editorId) {
                  page.select(null)
                }
              }}
              onDirtyChange={(dirty) => page.patch({ dirty })}
            />
          </DetailPanel>
        )}
      </DetailPanelSurface>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removingName ? t`Remove ${removingName}?` : t`Remove this skill?`,
          description: t`Members can no longer use it once their app next loads the organization's skills.`,
          confirmLabel: t`Remove skill`,
          onConfirm: remove,
        }}
      />
    </div>
  )
}
