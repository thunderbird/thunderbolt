/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { LayoutGroup, m } from 'framer-motion'
import { Plus, Zap } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'

import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { SettingsListBody, SettingsListPane, SettingsSectionLabel } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { PageHeader } from '@/components/ui/page-header'
import { PageSearch } from '@/components/ui/page-search'
import { skillMatchesQuery } from './display'
import { LibraryRow, skillRowTransition, type SkillListItem } from './library-row'

const noOrgSkills: SkillListItem[] = []

/**
 * Sidebar list for `/settings/skills`, and for the admin Skills screen. Skills
 * are grouped by enabled state (Enabled at top, Disabled below, then the
 * organization's skills read-only); each group keeps the order the caller
 * passes, which is by slug on both hosts. Pinning is managed
 * from the chat composer per product direction — this list offers no
 * pin / reorder controls and no pinned-state indicator.
 */
export const SkillsList = ({
  skills,
  activeSkillId,
  isEnabled,
  onToggleEnabled,
  onCreate,
  onSelectSkill,
  onEditSkill,
  onDeleteSkill,
  intro,
  isLoaded = true,
  orgSkills = noOrgSkills,
  emptyDescription = (
    <Trans>
      Skills are reusable instruction templates you summon in chat with{' '}
      <code className="rounded-md bg-secondary px-1 font-mono text-xs">/name</code>.
    </Trans>
  ),
}: {
  skills: SkillListItem[]
  activeSkillId: string | null
  isEnabled: (id: string) => boolean
  onToggleEnabled: (id: string, next: boolean) => void
  onCreate: () => void
  onSelectSkill: (id: string) => void
  onEditSkill: (id: string) => void
  onDeleteSkill: (id: string) => void
  /** Shown above the rows, such as the admin screen's description and its load state. */
  intro?: ReactNode
  /** False until the rows first arrive, so neither empty state shows while they load or after a failed read. */
  isLoaded?: boolean
  /** The organization's skills, listed read-only after the member's own. */
  orgSkills?: SkillListItem[]
  /** Replaces the empty state's description; `null` renders none. */
  emptyDescription?: ReactNode
}) => {
  const { t } = useLingui()
  const [search, setSearch] = useState('')

  const hasNoSkills = skills.length === 0 && orgSkills.length === 0
  // Like Groups, an empty list leaves the empty state's button as the only create action.
  const isEmpty = isLoaded && hasNoSkills && !search.trim()
  const { enabledRows, disabledRows, orgRows } = useMemo(() => {
    const query = search.trim()
    const filtered = skills.filter((s) => skillMatchesQuery(s, query))
    const enabled: SkillListItem[] = []
    const disabled: SkillListItem[] = []
    for (const s of filtered) {
      ;(isEnabled(s.id) ? enabled : disabled).push(s)
    }
    return {
      enabledRows: enabled,
      disabledRows: disabled,
      orgRows: orgSkills.filter((s) => skillMatchesQuery(s, query)),
    }
  }, [skills, orgSkills, search, isEnabled])

  // The shared settings Header (burger on mobile, drag region on Tauri)
  // always renders above this page, so the header row here starts at the
  // same `p-4` offset as the other settings pages. md:min-w mirrors the
  // agents/models pages: once the detail aside squeezes the list to this
  // floor, the column (header buttons included) stops sliding and tucks
  // under the panel via the parent's overflow clip.
  return (
    <SettingsListPane>
      <PageSearch onSearch={setSearch}>
        <PageHeader title={t`Skills`}>
          {!isEmpty && <PageSearch.Button />}
          {!isEmpty && <PageCreateAction label={t`New Skill`} onClick={onCreate} />}
        </PageHeader>

        {!isEmpty && <PageSearch.Input placeholder={t`Search skills`} onSearch={setSearch} />}
      </PageSearch>

      {/* LayoutGroup links the Enabled and Disabled <ul>s so a row's
          `layoutId` carries through when toggling enabled state — the row
          unmounts from one list and remounts in the other, and framer-motion
          animates between the two positions. */}
      <LayoutGroup>
        <SettingsListBody>
          {intro}
          {/* `layout="position"` on the wrappers (not full `layout`) so the
              containers reposition without animating their bounding-box
              SIZE — full `layout` interpolates height via a transform,
              which visibly stretches the `<h2>` inside as the section
              grows by a row. Children's cross-section positions are
              still smooth: `LibraryRow`'s `m.li layoutId` migrates the
              row across with its own delayed spring (`skillRowTransition`),
              and the wrapper's height jumps instantly to fit. */}
          {enabledRows.length > 0 && (
            <m.ul layout="position" transition={skillRowTransition} className="flex flex-col gap-4">
              {enabledRows.map((skill) => (
                <LibraryRow
                  key={skill.id}
                  skill={skill}
                  enabled
                  isActive={skill.id === activeSkillId}
                  onSelect={onSelectSkill}
                  onToggleEnabled={onToggleEnabled}
                  onEdit={onEditSkill}
                  onDelete={onDeleteSkill}
                />
              ))}
            </m.ul>
          )}

          {disabledRows.length > 0 && (
            // mt-4 visually separates the Disabled group from the enabled rows
            // above (the body's gap alone reads as one continuous list).
            <m.div layout="position" transition={skillRowTransition} className="mt-4 flex flex-col gap-2">
              <SettingsSectionLabel>
                <Trans>Disabled</Trans>
              </SettingsSectionLabel>
              <m.ul layout="position" transition={skillRowTransition} className="flex flex-col gap-4">
                {disabledRows.map((skill) => (
                  <LibraryRow
                    key={skill.id}
                    skill={skill}
                    enabled={false}
                    isActive={skill.id === activeSkillId}
                    onSelect={onSelectSkill}
                    onToggleEnabled={onToggleEnabled}
                    onEdit={onEditSkill}
                    onDelete={onDeleteSkill}
                  />
                ))}
              </m.ul>
            </m.div>
          )}

          {orgRows.length > 0 && (
            <m.div layout="position" transition={skillRowTransition} className="mt-4 flex flex-col gap-2">
              <SettingsSectionLabel>
                <Trans>Organization</Trans>
              </SettingsSectionLabel>
              <m.ul layout="position" transition={skillRowTransition} className="flex flex-col gap-4">
                {orgRows.map((skill) => (
                  <LibraryRow
                    key={skill.id}
                    skill={skill}
                    enabled
                    readOnly
                    isActive={skill.id === activeSkillId}
                    onSelect={onSelectSkill}
                    onToggleEnabled={onToggleEnabled}
                    onEdit={onEditSkill}
                    onDelete={onDeleteSkill}
                  />
                ))}
              </m.ul>
            </m.div>
          )}

          {isEmpty && (
            // The "I deleted everything" empty state — the list is the page's
            // main surface now, so the create CTA lives here.
            <EmptyState
              icon={Zap}
              title={t`No skills yet`}
              description={emptyDescription}
              action={
                <Button size="sm" variant="outline" onClick={onCreate}>
                  <Plus />
                  <Trans>Create your first skill</Trans>
                </Button>
              }
            />
          )}
          {isLoaded &&
            !hasNoSkills &&
            enabledRows.length === 0 &&
            disabledRows.length === 0 &&
            orgRows.length === 0 && (
              // Search-empty state: the library has skills but none match.
              <SettingsNoResults>
                <Trans>No matching skills.</Trans>
              </SettingsNoResults>
            )}
        </SettingsListBody>
      </LayoutGroup>
    </SettingsListPane>
  )
}
