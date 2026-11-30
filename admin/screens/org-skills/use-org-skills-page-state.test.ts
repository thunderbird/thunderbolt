/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { AdminApiError } from '../../api/client'
import { createAdminTestHarness, flush, type FakeReply } from '../../test-utils'
import { notes } from './org-skill-fixtures'
import { changedSkillFields, useOrgSkillsPageState } from './use-org-skills-page-state'

describe('changedSkillFields', () => {
  it('keeps only the form fields that differ from the ones the form opened with', () => {
    const values = { name: notes.name, label: 'Notes', description: notes.description, instruction: 'New.' }
    expect(changedSkillFields(notes, values)).toEqual({ label: 'Notes', instruction: 'New.' })
    expect(changedSkillFields(notes, { ...notes })).toEqual({})
  })
})

describe('useOrgSkillsPageState', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  afterEach(() => {
    cleanup()
  })

  /** The hook over a backend that holds each PATCH until the test answers it. */
  const renderWithHeldPatch = async () => {
    const held: ((reply: FakeReply) => void)[] = []
    const harness = createAdminTestHarness((request) =>
      request.method === 'PATCH'
        ? new Promise<FakeReply>((resolve) => held.push(resolve))
        : { body: { items: [notes] } },
    )
    const { result } = renderHook(() => useOrgSkillsPageState(), { wrapper: harness.wrapper })
    await flush()
    act(() => result.current.toggleEnabled(notes.id, false))
    await flush()
    return { result, answer: (reply: FakeReply) => held[0](reply) }
  }

  it('flips a switch at once and keeps it once the change lands', async () => {
    const { result, answer } = await renderWithHeldPatch()
    expect(result.current.isEnabled(notes.id)).toBe(false)

    answer({ body: { ...notes, enabled: false } })
    await flush()
    expect(result.current.isEnabled(notes.id)).toBe(false)
    expect(result.current.pageError).toBeNull()
  })

  it('rolls a switch back when its change fails', async () => {
    const { result, answer } = await renderWithHeldPatch()
    expect(result.current.isEnabled(notes.id)).toBe(false)

    answer({ status: 500, body: {} })
    await flush()
    expect(result.current.isEnabled(notes.id)).toBe(true)
    expect(result.current.pageError).toBeInstanceOf(AdminApiError)
  })

  it('names the skill a confirm is about to remove', async () => {
    const harness = createAdminTestHarness(() => ({ body: { items: [notes] } }))
    const { result } = renderHook(() => useOrgSkillsPageState(), { wrapper: harness.wrapper })
    await flush()
    act(() => result.current.page.patch({ removeId: notes.id }))
    expect(result.current.removingName).toBe('Release notes')
  })
})
