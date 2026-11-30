/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { eq } from 'drizzle-orm'
import { domMax, LazyMotion } from 'framer-motion'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'

import { SidebarProvider } from '@/components/ui/sidebar'
import * as skillDal from '@/dal/skills'
import { createSkill, getSkill, getSkillByName, setSkillPinned } from '@/dal'
// Import for side effect: registers the framer-motion `mock.module` so the
// `m.li layoutId` rows from `library-row.tsx` render to plain `<li>` and the
// `LazyMotion` wrapper below is the no-op passthrough.
import '@/test-utils/framer-motion-mock'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { orgSkillsTable, skillsTable } from '@/db/tables'
import { defaultSkillOfficeXlsx, defaultSkillWeather } from '@/defaults/skills'
import { officeXlsxSkill } from '@/office/skills/xlsx'
import { stubAppServer } from '@/test-utils/app-server'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import { getClock } from '@/testing-library'
import { SkillsView } from './skills-view'

beforeAll(async () => {
  await setupTestDatabase()
})

afterAll(async () => {
  await teardownTestDatabase()
})

beforeEach(async () => {
  await resetTestDatabase()
})

afterEach(() => {
  cleanup()
})

const Wrapper = ({ children }: { children: ReactNode }) => (
  <LazyMotion features={domMax}>
    <MemoryRouter>
      <SidebarProvider>{children}</SidebarProvider>
    </MemoryRouter>
  </LazyMotion>
)

/** Wrapper that mounts the route with router state, for deep-link tests. */
const wrapperWithNavState = (state: Record<string, unknown>) => {
  const WrapperWithState = ({ children }: { children: ReactNode }) => (
    <LazyMotion features={domMax}>
      <MemoryRouter initialEntries={[{ pathname: '/settings/skills', state }]}>
        <SidebarProvider>{children}</SidebarProvider>
      </MemoryRouter>
    </LazyMotion>
  )
  return WrapperWithState
}

// Flush pending mutation work + React's effect queue so the next assertion
// sees the post-write state. The global fake clock means microtasks scheduled
// by useMutation / setState don't run on their own.
const flush = async () => {
  await act(async () => {
    await getClock().runAllAsync()
  })
}

describe('SkillsView state machine', () => {
  describe('widget rendering contracts', () => {
    it('disables edit and remove for built-in skills while allowing enable/disable', async () => {
      await getDb().insert(skillsTable).values(defaultSkillWeather)

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const rowLabel = await waitForElement(() => screen.queryByText('Weather'))
      fireEvent.contextMenu(rowLabel)
      await flush()
      expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('aria-disabled', 'true')
      expect(screen.getByRole('menuitem', { name: 'Remove' })).toHaveAttribute('aria-disabled', 'true')

      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      await flush()
      fireEvent.click(rowLabel)
      await flush()
      expect(screen.getByText('Built-in skill · Read-only')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('switch', { name: 'Disable Weather' }))
      await flush()
      const disabledWeather = await getSkill(getDb(), defaultSkillWeather.id)
      expect(disabledWeather?.enabled).toBe(0)
    })

    it('shows the manual this build serves for an Office skill, not the stub its row holds', async () => {
      await getDb().insert(skillsTable).values(defaultSkillOfficeXlsx)

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const row = await waitForElement(() => screen.queryByText('Excel workbooks'))
      const server = stubAppServer()
      try {
        // The manual loads from its own chunk once the detail opens; an async act lets the suspended panel retry.
        await act(async () => {
          fireEvent.click(row)
        })
        expect(screen.getByText((text) => text.startsWith(officeXlsxSkill.split('\n')[0]))).toBeInTheDocument()
        expect(screen.queryByText(defaultSkillOfficeXlsx.instruction)).not.toBeInTheDocument()
      } finally {
        server.mockRestore()
      }
    })
  })

  describe('organization skills', () => {
    const orgSkill = {
      id: 'org-skill-1',
      name: 'release-notes',
      label: 'Release notes',
      description: 'Drafts release notes.',
      instruction: 'Group the changes by area.',
    }

    it('lists them read-only under their own section, with a badge and no switch or menu', async () => {
      await getDb().insert(orgSkillsTable).values(orgSkill)

      renderWithReactivity(<SkillsView />, { tables: ['skills', 'org_skills'], wrapper: Wrapper })

      const row = await waitForElement(() => screen.queryByRole('button', { name: 'Open Release notes' }))
      expect(screen.getByText('From your organization')).toBeInTheDocument()
      expect(within(row).getByText('Organization')).toBeInTheDocument()
      expect(screen.queryByRole('switch', { name: /Release notes/ })).not.toBeInTheDocument()
      expect(screen.queryByText('No skills yet')).not.toBeInTheDocument()

      fireEvent.click(row)
      await flush()
      expect(screen.getByText('From your organization · Read-only')).toBeInTheDocument()
      expect(screen.getByText(orgSkill.instruction)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'More' })).not.toBeInTheDocument()
    })

    it("leaves out one whose slug or name the member's own skill has", async () => {
      const kept = { ...orgSkill, id: 'org-skill-2', name: 'standup', label: 'Standup' }
      const sameName = { ...orgSkill, id: 'org-skill-3', name: 'team-notes', label: 'My notes' }
      await getDb().insert(orgSkillsTable).values([orgSkill, kept, sameName])
      await createSkill(getDb(), { name: orgSkill.name, label: 'My notes', description: 'd', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills', 'org_skills'], wrapper: Wrapper })

      // Both watches have resolved once the member's row and the org row with no collision show.
      await waitForElement(() => screen.queryByRole('button', { name: 'Open Standup' }))
      await waitForElement(() => screen.queryByRole('button', { name: 'Open My notes' }))
      expect(screen.getAllByRole('button', { name: 'Open My notes' })).toHaveLength(1)
      expect(screen.queryByRole('button', { name: 'Open Release notes' })).not.toBeInTheDocument()
    })

    it('falls back to the detail when a startEditSkill deep link names an org skill that loads later', async () => {
      const { triggerChange } = renderWithReactivity(<SkillsView />, {
        tables: ['skills', 'org_skills'],
        wrapper: wrapperWithNavState({ startEditSkill: orgSkill.id }),
      })
      await flush()
      await getDb().insert(orgSkillsTable).values(orgSkill)
      triggerChange(['org_skills'])

      await waitForElement(() => screen.queryByText('From your organization · Read-only'))
      expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Open Release notes' })).toHaveAttribute('aria-pressed', 'true')

      fireEvent.click(screen.getAllByRole('button', { name: /^Close/ })[0])
      await flush()
      expect(screen.getByRole('button', { name: 'Open Release notes' })).toHaveAttribute('aria-pressed', 'false')
    })
  })

  describe('handleToggleEnabled — auto-unpin on disable', () => {
    it('unpins a pinned skill when its row switch is turned off', async () => {
      const skill = await createSkill(getDb(), {
        name: 'meeting-notes',
        label: 'Meeting Notes',
        description: 'desc',
        instruction: 'do stuff',
      })
      await setSkillPinned(getDb(), skill.id, 0)

      const { triggerChange } = renderWithReactivity(<SkillsView />, {
        tables: ['skills'],
        wrapper: Wrapper,
      })

      const switchEl = await waitForElement(() => screen.queryByRole('switch', { name: /Disable Meeting Notes/ }))
      fireEvent.click(switchEl)
      await flush()
      triggerChange(['skills'])
      await flush()

      const after = await getSkill(getDb(), skill.id)
      expect(after?.enabled).toBe(0)
      expect(after?.pinnedOrder).toBeNull()
    })

    it('unpins a legacy-pinned widget skill when disabled', async () => {
      await getDb().insert(skillsTable).values(defaultSkillWeather)

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const switchEl = await waitForElement(() => screen.queryByRole('switch', { name: /Disable Weather/ }))
      fireEvent.click(switchEl)
      await flush()

      const after = await getSkill(getDb(), defaultSkillWeather.id)
      expect(after?.enabled).toBe(0)
      expect(after?.pinnedOrder).toBeNull()
    })

    it('does not auto-repin when toggling enabled back on', async () => {
      const skill = await createSkill(getDb(), {
        name: 'weekly-review',
        label: 'Weekly Review',
        description: 'desc',
        instruction: 'plan',
      })
      // Start disabled, not pinned.
      await getDb().update(skillsTable).set({ enabled: 0 }).where(eq(skillsTable.id, skill.id))

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const switchEl = await waitForElement(() => screen.queryByRole('switch', { name: /Enable Weekly Review/ }))
      fireEvent.click(switchEl)
      await flush()

      const after = await getSkill(getDb(), skill.id)
      expect(after?.enabled).toBe(1)
      expect(after?.pinnedOrder).toBeNull()
    })
  })

  describe('dependents dialog dispatch', () => {
    it('blocks a direct disable when other skills reference the target', async () => {
      // /a is referenced by /b. Disabling /a should open the dependents-aware
      // confirm dialog instead of immediately setting enabled=0.
      await createSkill(getDb(), { name: 'a', label: 'Skill A', description: 'desc a', instruction: 'standalone' })
      await createSkill(getDb(), { name: 'b', label: 'Skill B', description: 'desc b', instruction: 'then run /a' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const switchA = await waitForElement(() => screen.queryByRole('switch', { name: /Disable Skill A/ }))
      fireEvent.click(switchA)
      await flush()

      // Scope dialog assertions to the dialog itself, since the skill list
      // underneath repeats display names.
      const dialog = await waitForElement(() => screen.queryByRole('alertdialog'))
      expect(within(dialog).getByText('Disable Skill A?')).toBeInTheDocument()
      expect(within(dialog).getByText(/One skill references this/)).toBeInTheDocument()
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeInTheDocument()

      // /a is still enabled — the user hasn't confirmed.
      const aRecord = await getSkillByName(getDb(), 'a')
      expect(aRecord?.enabled).toBe(1)
    })
  })

  describe('form validation', () => {
    it('shows the spec violation inline as the user edits the slug directly', async () => {
      // Seed a skill so we're not in the empty-state branch when opening Create.
      await createSkill(getDb(), { name: 'seed', label: 'Seed', description: 'desc', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const createBtn = await waitForElement(() => screen.queryByRole('button', { name: 'New Skill' }))
      fireEvent.click(createBtn)
      await flush()

      // Typing in Name auto-slugifies (never invalid), so the spec error can
      // only come from a manual Slug edit.
      const slugInput = screen.getByRole('textbox', { name: 'Slug' }) as HTMLInputElement
      fireEvent.change(slugInput, { target: { value: 'Has-Caps' } })
      await flush()

      expect(screen.getByText(/lowercase letters, numbers, and hyphens/i)).toBeInTheDocument()
      const submitBtn = screen.getByRole('button', { name: 'Create' })
      expect(submitBtn).toBeDisabled()
    })

    it('auto-generates the slug from the Name until the slug is edited', async () => {
      await createSkill(getDb(), { name: 'seed', label: 'Seed', description: 'desc', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const createBtn = await waitForElement(() => screen.queryByRole('button', { name: 'New Skill' }))
      fireEvent.click(createBtn)
      await flush()

      const nameInput = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      const slugInput = screen.getByRole('textbox', { name: 'Slug' }) as HTMLInputElement

      fireEvent.change(nameInput, { target: { value: 'Meeting Notes!' } })
      await flush()
      expect(slugInput.value).toBe('meeting-notes')

      // Manual slug edit detaches auto-generation.
      fireEvent.change(slugInput, { target: { value: 'custom-slug' } })
      fireEvent.change(nameInput, { target: { value: 'Renamed Again' } })
      await flush()
      expect(slugInput.value).toBe('custom-slug')
    })

    it('opens the edit form directly for the startEditSkill deep link', async () => {
      // The chat skills bar's chip menu "Edit skill" navigates with
      // `startEditSkill: <id>` — lands in the edit form, not the detail view.
      const created = await createSkill(getDb(), {
        name: 'daily-brief',
        label: 'Daily Brief',
        description: 'desc',
        instruction: 'do stuff',
      })

      renderWithReactivity(<SkillsView />, {
        tables: ['skills'],
        wrapper: wrapperWithNavState({ startEditSkill: created.id }),
      })

      await waitForElement(() => screen.queryByText('Edit Skill'))
      const nameInput = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      expect(nameInput.value).toBe('Daily Brief')
      expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    })

    it('surfaces SkillNameTakenError inline when submitting a duplicate name', async () => {
      await createSkill(getDb(), { name: 'meeting-notes', label: 'Meeting Notes', description: 'd', instruction: 'i' })
      await createSkill(getDb(), { name: 'other', label: 'Other', description: 'd', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })

      const createBtn = await waitForElement(() => screen.queryByRole('button', { name: 'New Skill' }))
      fireEvent.click(createBtn)
      await flush()

      // Typing the colliding name auto-generates the colliding slug.
      const nameInput = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      fireEvent.change(nameInput, { target: { value: 'Meeting Notes' } })
      const descInput = screen.getByRole('textbox', { name: /Description/ }) as HTMLTextAreaElement
      fireEvent.change(descInput, { target: { value: 'collision test' } })
      const instInput = screen.getByRole('textbox', { name: /Instructions/ }) as HTMLTextAreaElement
      fireEvent.change(instInput, { target: { value: 'do thing' } })
      await flush()

      fireEvent.click(screen.getByRole('button', { name: 'Create' }))
      await flush()

      const errorText = await waitForElement(() => screen.queryByText(/already exists/i))
      expect(errorText).toBeTruthy()
    })
  })

  describe('panel visibility', () => {
    it('shows no detail panel until a skill is explicitly selected (no first-skill fallback)', async () => {
      await createSkill(getDb(), { name: 'alpha', label: 'Alpha', description: 'd', instruction: 'do alpha things' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })
      await waitForElement(() => screen.queryByText('Alpha'))

      // The detail surface (with its close affordance) must not auto-open.
      expect(screen.queryByRole('button', { name: 'Close details' })).not.toBeInTheDocument()
      expect(screen.queryByText('do alpha things')).not.toBeInTheDocument()

      fireEvent.click(screen.getByText('Alpha'))
      await flush()

      expect(screen.getByText('do alpha things')).toBeInTheDocument()
    })
  })

  describe('dirty form guard', () => {
    const openCreateFormAndDirty = async () => {
      const createBtn = await waitForElement(() => screen.queryByRole('button', { name: 'New Skill' }))
      fireEvent.click(createBtn)
      await flush()
      const nameInput = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      fireEvent.change(nameInput, { target: { value: 'Draft' } })
      await flush()
    }

    const editSkillFromRowContextMenu = async (label: string) => {
      fireEvent.contextMenu(screen.getByText(label))
      await flush()
      fireEvent.click(await waitForElement(() => screen.queryByText('Edit')))
      await flush()
    }

    it('editing another skill from a dirty create form routes through the discard dialog', async () => {
      await createSkill(getDb(), { name: 'alpha', label: 'Alpha', description: 'd', instruction: 'i' })
      await createSkill(getDb(), { name: 'beta', label: 'Beta', description: 'd', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })
      await waitForElement(() => screen.queryByText('Beta'))

      await openCreateFormAndDirty()
      await editSkillFromRowContextMenu('Beta')

      // Guarded: the dialog appears instead of the click silently dying.
      expect(screen.getByText('Leave without creating?')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
      await flush()

      // Confirming lands in a fresh edit form on the target skill.
      const editName = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      expect(editName.value).toBe('Beta')
      const editSlug = screen.getByRole('textbox', { name: 'Slug' }) as HTMLInputElement
      expect(editSlug.value).toBe('beta')
      expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
    })

    it('"Keep editing" preserves the dirty form', async () => {
      await createSkill(getDb(), { name: 'alpha', label: 'Alpha', description: 'd', instruction: 'i' })
      await createSkill(getDb(), { name: 'beta', label: 'Beta', description: 'd', instruction: 'i' })

      renderWithReactivity(<SkillsView />, { tables: ['skills'], wrapper: Wrapper })
      await waitForElement(() => screen.queryByText('Beta'))

      await openCreateFormAndDirty()
      await editSkillFromRowContextMenu('Beta')

      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
      await flush()

      const nameInput = screen.getByRole('textbox', { name: 'Name' }) as HTMLInputElement
      expect(nameInput.value).toBe('Draft')
    })
  })
})

it.each(['resolve', 'reject'] as const)('keeps a replacement skill form when an abandoned save %s', async (outcome) => {
  const skill = await createSkill(getDb(), {
    name: 'original',
    label: 'Original',
    description: 'Description',
    instruction: 'Instruction',
  })
  const pending = Promise.withResolvers<void>()
  const update = spyOn(skillDal, 'updateSkill').mockImplementation(() => pending.promise)
  try {
    renderWithReactivity(<SkillsView />, {
      tables: ['skills'],
      wrapper: wrapperWithNavState({ startEditSkill: skill.id }),
    })
    await waitForElement(() => screen.queryByText('Edit Skill'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Changed' } })
    const save = screen.getByRole('button', { name: 'Save' })
    act(() => {
      fireEvent.click(save)
      fireEvent.click(save)
    })
    await flush()
    expect(update).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'New Skill' }))
    await flush()
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Replacement' } })
    await act(async () => {
      if (outcome === 'resolve') {
        pending.resolve()
      } else {
        pending.reject(new Error('old save failed'))
      }
      await getClock().runAllAsync()
    })
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Replacement')
    expect(screen.queryByText("Couldn't save the skill. Please try again.")).not.toBeInTheDocument()
  } finally {
    update.mockRestore()
  }
})
