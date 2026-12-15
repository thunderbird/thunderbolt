/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Meta, StoryObj } from '@storybook/react-vite'

import { RetentionPrototype } from './retention-prototype'

/**
 * Clickable prototypes for per-chat retention. Every story shares one picker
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
  },
  args: { surface: 'popover', policy: 'none', defaultSource: 'account', startOpen: false },
} satisfies Meta<typeof RetentionPrototype>

export default meta
type Story = StoryObj<typeof meta>

const describe = (story: string) => ({ docs: { description: { story } } })

export const HeaderPill: Story = {
  name: 'A · Header pill',
  args: { surface: 'popover' },
  parameters: describe(
    'Keep shows as a quiet icon in the header. Choosing Auto-delete or Incognito turns it into a labelled pill, so the state is always visible. The popover applies choices live.',
  ),
}

export const DetailsPanel: Story = {
  name: 'B · Details panel',
  args: { surface: 'panel', startOpen: true },
  parameters: describe(
    'A panel toggle opens chat details, with retention as a section beside the summary and the sidebar’s chat actions at the bottom.',
  ),
}

export const TitleMenu: Story = {
  name: 'C · Title menu',
  args: { surface: 'title' },
  parameters: describe(
    'The chat title opens one menu: agent, Chat retention with its current value, then Rename, Move, Export, and Delete. A non-default retention adds its icon next to the title.',
  ),
}

export const BubbleModal: Story = {
  name: 'D · Bubble and modal (PRD)',
  args: { surface: 'modal' },
  parameters: describe(
    'The PRD’s version. A chat bubble in the header turns dashed once the chat is temporary, and opens a modal that applies the choice on Save.',
  ),
}

export const InProject: Story = {
  name: 'In a project',
  args: { surface: 'popover', defaultSource: 'project', startOpen: true },
  parameters: describe(
    'The chat inherits its project’s 30-day rule. Choosing something else overrides it, and Use project setting puts it back.',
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
  parameters: describe('The organization deletes every chat after 30 days. The control only explains the rule.'),
}

export const OrgIncognito: Story = {
  name: 'Org · Always incognito',
  args: { surface: 'popover', policy: 'incognito', startOpen: true },
  parameters: describe('The organization makes every chat incognito. The control only explains the rule.'),
}
