/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@testing-library/jest-dom'
import { cleanup, render, screen } from '@testing-library/react'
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
})
