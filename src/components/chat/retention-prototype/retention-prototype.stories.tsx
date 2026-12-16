/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Meta, StoryObj } from '@storybook/react-vite'

import { RetentionPrototype } from './retention-prototype'

/**
 * Clickable prototypes for per-session retention. Every story shares one picker
 * with three options (Keep, Auto-delete, Incognito); only where the control
 * lives changes. Each decision leaves one line in the transcript, and the
 * latest line's Change link reopens the control.
 *
 * Nothing here is persisted.
 */

const meta = {
  title: 'Chat/RetentionPrototype',
  component: RetentionPrototype,
  parameters: { layout: 'fullscreen' },
  argTypes: {
    surface: { control: 'inline-radio', options: ['popover', 'panel', 'title', 'modal'] },
    policy: { control: 'inline-radio', options: ['none', 'max30d', 'fixed30d', 'incognito'] },
    defaultSource: { control: 'inline-radio', options: ['account', 'project'] },
    startOpen: { control: 'boolean' },
    initialRetention: { control: 'inline-radio', options: ['keep', '7d', '30d', '3mo', 'incognito'] },
  },
  args: { surface: 'popover', policy: 'none', defaultSource: 'account', startOpen: false },
} satisfies Meta<typeof RetentionPrototype>

export default meta
type Story = StoryObj<typeof meta>

const describe = (story: string) => ({ docs: { description: { story } } })

export const HeaderPill: Story = {
  name: 'A · Header icon',
  args: { surface: 'popover' },
  parameters: describe(
    'An icon-only control in the header: a cloud when the session is kept, a timer when it auto-deletes, a dashed bubble when it is incognito. Hovering shows the detail (for auto-delete, the date and duration). The popover applies choices live.',
  ),
}

export const HeaderIncognitoBorder: Story = {
  name: 'A1 · Incognito session',
  args: { surface: 'popover', initialRetention: 'incognito' },
  parameters: describe(
    'Like Claude: the session becomes an inset card on an inverted surround, under an "Incognito session" strip. The composer outline turns dashed.',
  ),
}

export const HeaderAutoDelete: Story = {
  name: 'A2 · Auto-delete session',
  args: { surface: 'popover', initialRetention: '30d' },
  parameters: describe('The timer icon on its own; hover it to see the deletion date and duration.'),
}

export const DetailsPanel: Story = {
  name: 'B · Details panel',
  args: { surface: 'panel', startOpen: true },
  parameters: describe(
    'A panel toggle opens session details, with retention as a section beside the summary and the sidebar’s session actions at the bottom.',
  ),
}

export const TitleMenu: Story = {
  name: 'C · Title menu',
  args: { surface: 'title' },
  parameters: describe(
    'The session title opens one menu: agent, Session retention with its current value, then Rename, Move, Export, and Delete. A non-default retention adds its icon next to the title.',
  ),
}

export const BubbleModal: Story = {
  name: 'D · Bubble and modal (PRD)',
  args: { surface: 'modal' },
  parameters: describe(
    'The PRD’s version. A bubble in the header turns dashed once the session is temporary, and opens a modal that applies the choice on Save.',
  ),
}

export const InProject: Story = {
  name: 'In a project',
  args: { surface: 'popover', defaultSource: 'project', startOpen: true },
  parameters: describe(
    'The session inherits its project’s 30-day rule. Choosing something else overrides it, and Use project setting puts it back.',
  ),
}

export const OrgCap: Story = {
  name: 'Org · 30-day maximum',
  args: { surface: 'popover', policy: 'max30d', startOpen: true },
  parameters: describe(
    'The organization caps retention at 30 days. Members still choose, but Keep and 3 months are unavailable.',
  ),
}

export const OrgFixed: Story = {
  name: 'Org · Always 30 days',
  args: { surface: 'popover', policy: 'fixed30d', startOpen: true },
  parameters: describe('The organization deletes every session after 30 days. The control only explains the rule.'),
}

export const OrgIncognito: Story = {
  name: 'Org · Always incognito',
  args: { surface: 'popover', policy: 'incognito', startOpen: true },
  parameters: describe('The organization makes every session incognito. The control only explains the rule.'),
}
