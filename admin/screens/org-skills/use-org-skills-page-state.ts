/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useOptimistic, useRef, useState, useTransition } from 'react'
import type { SkillFormValues } from '@/skills/skill-form'
import type { OrgSkill, UpdateOrgSkillBody } from '@shared/org-skills'
import { type AdminApi, AdminApiError } from '../../api/client'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { useResourcePageState } from '../../components/use-resource-page-state'

const noSkills: OrgSkill[] = []

const formFields = ['name', 'label', 'description', 'instruction'] as const

/**
 * The form fields that differ from the values the form opened with, so a save never undoes an edit
 * another admin made to a field this one left alone.
 */
export const changedSkillFields = (opened: SkillFormValues, values: SkillFormValues): UpdateOrgSkillBody =>
  Object.fromEntries(
    formFields.filter((field) => values[field] !== opened[field]).map((field) => [field, values[field]]),
  )

const isSkillGone = (error: unknown) => error instanceof AdminApiError && error.code === 'ORG_SKILL_NOT_FOUND'

/** The org's skills read, shared by the skills page and the built-in agent panel's count. */
export const orgSkillsListQuery = (api: AdminApi) => ({
  queryKey: adminQueryKeys.orgSkills.list(),
  queryFn: api.orgSkills.list,
})

/**
 * The org skills list, the open skill (`new` while creating one), and saving, switching and removing
 * a skill. A switch flips at once and rolls back when its change fails, with the failure in `pageError`.
 * A change to a skill another admin removed reads the list again, so the skill leaves it.
 */
export const useOrgSkillsPageState = () => {
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const page = useResourcePageState()
  const listKey = adminQueryKeys.orgSkills.list()
  const list = useQuery(orgSkillsListQuery(api))
  const [skills, setOptimisticEnabled] = useOptimistic(
    list.data ?? noSkills,
    (current, { id, enabled }: { id: string; enabled: boolean }) =>
      current.map((skill) => (skill.id === id ? { ...skill, enabled } : skill)),
  )
  const [, startToggle] = useTransition()
  const [pageError, setPageError] = useState<unknown>(null)

  const refetch = () => queryClient.invalidateQueries({ queryKey: listKey })

  const selected = skills.find(({ id }) => id === page.selectedId)
  // A skill that left the list (another admin removed it) closes the panel and drops its unsaved edits.
  if (list.data && page.selectedId !== null && page.selectedId !== 'new' && !selected) {
    page.select(null)
  }

  /**
   * Create the skill, or save the fields changed since the form opened on `opened`; a change of
   * nothing (a trailing space the form trims) sends nothing. A skill another admin removed closes
   * the panel and says so on the page. Any other refusal throws, for the form to show.
   */
  const save = async (values: SkillFormValues, opened?: OrgSkill) => {
    setPageError(null)
    if (!opened) {
      await api.orgSkills.create(values)
      await refetch()
      return
    }
    const changes = changedSkillFields(opened, values)
    if (Object.keys(changes).length === 0) {
      return
    }
    try {
      await api.orgSkills.update(opened.id, changes)
    } catch (error) {
      if (!isSkillGone(error)) {
        throw error
      }
      page.select(null)
      setPageError(error)
    }
    await refetch()
  }

  const togglingIds = useRef(new Set<string>())

  /** One change per skill at a time, so a quick off and on cannot reach the backend out of order. */
  const toggleEnabled = (id: string, enabled: boolean) => {
    if (togglingIds.current.has(id)) {
      return
    }
    togglingIds.current.add(id)
    setPageError(null)
    startToggle(async () => {
      setOptimisticEnabled({ id, enabled })
      try {
        const saved = await api.orgSkills.update(id, { enabled })
        // Stored before the transition ends, so the switch never snaps back to the old value.
        queryClient.setQueryData<OrgSkill[]>(listKey, (current = []) =>
          current.map((skill) => (skill.id === id ? saved : skill)),
        )
      } catch (error) {
        setPageError(error)
        await refetch()
      } finally {
        togglingIds.current.delete(id)
      }
    })
  }

  /** Remove a skill; the confirm dialog closes the panel. One another admin removed first counts as removed. */
  const remove = async (skillId: string) => {
    setPageError(null)
    try {
      await api.orgSkills.remove(skillId)
    } catch (error) {
      if (!isSkillGone(error)) {
        throw error
      }
    }
    await refetch()
  }

  const isEnabled = useCallback((id: string) => skills.some((skill) => skill.id === id && skill.enabled), [skills])

  return {
    page,
    list,
    skills,
    selected,
    isEnabled,
    toggleEnabled,
    pageError,
    save,
    remove,
    removingName: skills.find(({ id }) => id === page.removeId)?.label ?? '',
  }
}
