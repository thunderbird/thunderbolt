/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'bun:test'
import { domMax, LazyMotion } from 'framer-motion'
import type { ComponentProps, ReactNode } from 'react'
import { MemoryRouter } from 'react-router'

import { SidebarProvider } from '@/components/ui/sidebar'
import '@/test-utils/framer-motion-mock'
import type { SkillListItem } from './library-row'
import { SkillsList } from './skills-list'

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

const noop = () => {}

const renderList = (props: Partial<ComponentProps<typeof SkillsList>> = {}) =>
  render(
    <SkillsList
      skills={[]}
      activeSkillId={null}
      isEnabled={() => true}
      onToggleEnabled={noop}
      onCreate={noop}
      onSelectSkill={noop}
      onEditSkill={noop}
      onDeleteSkill={noop}
      {...props}
    />,
    { wrapper: Wrapper },
  )

describe('SkillsList', () => {
  it('lists rows that carry only what a row shows, with the intro above them', () => {
    const skill: SkillListItem = { id: 'org-1', name: 'release-notes', label: 'Release notes', description: 'Notes.' }
    renderList({ skills: [skill], intro: <p>Skills for the whole organization.</p> })

    expect(screen.getByText('Skills for the whole organization.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Open Release notes' })).toBeInTheDocument()
  })

  it('shows neither empty state before its rows load', () => {
    renderList({ isLoaded: false, intro: <p>Loading</p> })
    expect(screen.getByText('Loading')).toBeInTheDocument()
    expect(screen.queryByText('No skills yet')).toBeNull()
    expect(screen.queryByText('No matching skills.')).toBeNull()
  })

  it('keeps the header search and create action when the last skill goes with a search active', () => {
    const skill: SkillListItem = { id: 's1', name: 'standup', label: 'Standup', description: 'Daily.' }
    const props = {
      activeSkillId: null,
      isEnabled: () => true,
      onToggleEnabled: noop,
      onCreate: noop,
      onSelectSkill: noop,
      onEditSkill: noop,
      onDeleteSkill: noop,
    }
    const { rerender } = renderList({ skills: [skill] })
    fireEvent.change(screen.getByPlaceholderText('Search skills'), { target: { value: 'stand' } })
    rerender(<SkillsList {...props} skills={[]} />)

    expect(screen.getByPlaceholderText('Search skills')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'New Skill' })).toBeInTheDocument()
    expect(screen.queryByText('No skills yet')).toBeNull()
  })

  describe('with no skills', () => {
    it('offers the first-skill button and hides the header search and create action', () => {
      renderList({ isLoaded: true })
      expect(screen.getByText('No skills yet')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Create your first skill' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'New Skill' })).toBeNull()
      expect(screen.queryByPlaceholderText('Search skills')).toBeNull()
    })

    it('shows the default description, or none for null', () => {
      const { unmount } = renderList({ isLoaded: true })
      expect(screen.getByText(/reusable instruction templates/)).toBeInTheDocument()
      unmount()
      renderList({ isLoaded: true, emptyDescription: null })
      expect(screen.queryByText(/reusable instruction templates/)).toBeNull()
    })
  })

  describe('organization skills', () => {
    const mine: SkillListItem = { id: 'mine-1', name: 'drafts', label: 'Drafts', description: 'Mine.' }
    const org: SkillListItem[] = [
      { id: 'org-1', name: 'release-notes', label: 'Release notes', description: 'Org.' },
      { id: 'org-2', name: 'standup', label: 'Standup', description: 'Org.' },
    ]

    it('lists them after the disabled skills, badged, with no switch', () => {
      renderList({ skills: [mine], orgSkills: org, isEnabled: () => false })

      const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)
      expect(headings).toEqual(['Disabled', 'Organization'])
      const row = screen.getByRole('button', { name: 'Open Release notes' })
      expect(within(row).getByText('Organization')).toBeInTheDocument()
      expect(screen.getAllByRole('switch')).toHaveLength(1)
      expect(screen.getByRole('switch', { name: 'Enable Drafts' })).toBeInTheDocument()
    })

    it('counts them as the library, so the first-skill empty state stays away', () => {
      renderList({ orgSkills: org })
      expect(screen.queryByText('No skills yet')).toBeNull()
      expect(screen.getByRole('heading', { name: 'Organization' })).toBeInTheDocument()
    })

    it('narrows them with the search', () => {
      renderList({ skills: [mine], orgSkills: org })
      fireEvent.change(screen.getByPlaceholderText('Search skills'), { target: { value: 'stand' } })

      expect(screen.getByRole('button', { name: 'Open Standup' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Open Release notes' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Open Drafts' })).toBeNull()

      fireEvent.change(screen.getByPlaceholderText('Search skills'), { target: { value: 'zzz' } })
      expect(screen.queryByRole('heading', { name: 'Organization' })).toBeNull()
      expect(screen.getByText('No matching skills.')).toBeInTheDocument()
    })
  })
})
