/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useConfigStore } from '@/api/config-store'
import { useDatabase } from '@/contexts'
import { selectListedSkillRows } from '@/defaults/skills'
import { selectOperatorAppName } from '@/lib/branding-selectors'
import {
  createSkill,
  getAllSkills,
  getPinnedSkills,
  reorderPins,
  setSkillEnabled,
  setSkillPinned,
  softDeleteSkill,
  updateSkill,
  type CreateSkillInput,
  type UpdateSkillInput,
} from '@/dal'
import { getOrgSkills } from '@/dal/org-skills'
import type { Skill } from '@/types'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useMemo } from 'react'
import { toLibrarySkill } from './org-skills'

// `@powersync/tanstack-react-query` auto-invalidates this query whenever the
// `skills` table fires a `tablesUpdated` event (Drizzle writes through
// PowerSync's `writeLock`, which routes through SQLite's commit hook). That
// path *does* fire — but PowerSync wraps the listener in a 30ms
// `throttleTrailing` (`DEFAULT_WATCH_THROTTLE_MS` in `@powersync/common`),
// so the row a mutation just wrote can miss the very next render. Explicit
// invalidation on mutation success cuts that to zero latency.
export const skillsQueryKey = ['skills']

/**
 * Read-only subscription to all non-deleted skills a deployment lists (see
 * `selectListedSkillRows`), for callers that only read them:
 * {@link useLibrarySkills}, {@link useEnabledSkills}, and the sent-message
 * skill badges. Reading through this hook avoids registering `useMutation`s for
 * create/update/remove a caller won't use — React Query already deduplicates the
 * underlying query by key.
 */
export const useSkillsQuery = () => {
  const db = useDatabase()
  const {
    data = [],
    isLoading,
    isFetching,
  } = useQuery({
    queryKey: skillsQueryKey,
    query: toCompilableQuery(getAllSkills(db)),
  })
  const keepsThunderboltName = useConfigStore((state) => selectOperatorAppName(state.config) === undefined)
  const skills = useMemo(
    () => selectListedSkillRows(data as Skill[], keepsThunderboltName) as Skill[],
    [data, keepsThunderboltName],
  )
  return { skills, isLoading, isFetching }
}

/**
 * Library of non-deleted skills + mutations to create / update / soft-delete.
 */
export const useLibrarySkills = () => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const invalidate = () => queryClient.invalidateQueries({ queryKey: skillsQueryKey })
  const { skills, isLoading, isFetching } = useSkillsQuery()

  const create = useMutation({
    mutationFn: (input: CreateSkillInput) => createSkill(db, input),
    onSuccess: invalidate,
  })
  const update = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateSkillInput }) => updateSkill(db, id, patch),
    onSuccess: invalidate,
  })
  const remove = useMutation({
    mutationFn: (id: string) => softDeleteSkill(db, id),
    onSuccess: invalidate,
  })

  return {
    skills,
    isLoading,
    /** True while a refetch is in flight, such as the one after another writer (the agent) changed the table. */
    isFetching,
    createSkill: create.mutateAsync,
    updateSkill: update.mutateAsync,
    softDeleteSkill: remove.mutateAsync,
  }
}

/**
 * Pinned skills (in `pinned_order`) + pin / unpin / reorder mutations.
 * `pinnedSet` is a `Set<string>` of pinned skill ids for O(1) `has()` checks
 * from list / detail rendering.
 */
export const usePinnedSkills = () => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const invalidate = () => queryClient.invalidateQueries({ queryKey: skillsQueryKey })

  const { data: pinned = [] } = useQuery({
    queryKey: [...skillsQueryKey, 'pinned'],
    query: toCompilableQuery(getPinnedSkills(db)),
  })
  // A built-in this build does not ship stays out of the chips; the row itself is left as it is.
  const pinnedSkills = useMemo(() => selectListedSkillRows(pinned as Skill[], true) as Skill[], [pinned])

  const pinnedSet = useMemo(() => new Set(pinnedSkills.map((s) => s.id)), [pinnedSkills])

  const pin = useMutation({
    mutationFn: ({ id, order }: { id: string; order: number | null }) => setSkillPinned(db, id, order),
    onSuccess: invalidate,
  })
  const reorder = useMutation({
    mutationFn: (ids: string[]) => reorderPins(db, ids),
    onSuccess: invalidate,
  })

  /**
   * Toggle pin state. Pins land at the next available position (current count).
   * Throws `PinLimitExceededError` if the cap is reached — callers should
   * surface this inline on the trigger control.
   */
  const togglePin = async (id: string) => {
    if (pinnedSet.has(id)) {
      await pin.mutateAsync({ id, order: null })
    } else {
      // After every stored pin, a hidden built-in's included, so the new one never shares its position.
      await pin.mutateAsync({ id, order: pinned.length })
    }
  }

  return {
    pinned: pinnedSkills,
    pinnedSet,
    togglePin,
    reorderPins: reorder.mutateAsync,
  }
}

/**
 * Enabled-state lookup + toggle. Subscribes to the shared library query (not
 * `useLibrarySkills`) so co-located callers don't register the create/update/
 * remove mutations they won't use.
 */
export const useEnabledSkills = () => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const invalidate = () => queryClient.invalidateQueries({ queryKey: skillsQueryKey })
  const { skills } = useSkillsQuery()

  const enabledById = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const skill of skills) {
      map.set(skill.id, skill.enabled === 1)
    }
    return map
  }, [skills])

  const set = useMutation({
    mutationFn: ({ id, next }: { id: string; next: boolean }) => setSkillEnabled(db, id, next),
    onSuccess: invalidate,
  })

  const isEnabled = (id: string) => enabledById.get(id) ?? true
  const setEnabled = (id: string, next: boolean) => set.mutateAsync({ id, next })

  return { isEnabled, setEnabled }
}

const noOrgRows: Awaited<ReturnType<typeof getOrgSkills>> = []

/**
 * The org's skills, as read-only skill rows, and their ids. The org resources sync rewrites the
 * local-only `org_skills` table through the same database, so the watch picks its changes up.
 */
export const useOrgSkills = () => {
  const db = useDatabase()
  const { data = noOrgRows, isLoading } = useQuery({
    queryKey: ['org-skills'],
    query: toCompilableQuery(getOrgSkills(db)),
  })
  return useMemo(() => {
    const orgSkills = data.map(toLibrarySkill)
    const orgSkillIds: ReadonlySet<string> = new Set(orgSkills.map(({ id }) => id))
    return { orgSkills, orgSkillIds, isLoading }
  }, [data, isLoading])
}
