/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Meta, StoryObj } from '@storybook/react-vite'

import { UserMenuOverview } from './user-menu-overview'
import { UserMenuPrototype } from './user-menu-prototype'

/**
 * THU-1508 "Hard to tell whether a user is signed in or not": the bottom-left
 * cloud icon becomes a user control. Signed in, it shows the avatar and name,
 * with sync health as a dot on the avatar; signed out, it says "Sign in".
 * The menu holds the account header, a Cloud sync row that opens the setting,
 * Settings, Devices, Language, Help & feedback and Log out.
 *
 * Nothing here is persisted.
 */

const meta = {
  title: 'Sidebar/UserMenuPrototype',
  component: UserMenuPrototype,
  parameters: { layout: 'fullscreen' },
  argTypes: {
    state: {
      control: 'inline-radio',
      options: ['loading', 'signed-out', 'synced', 'connecting', 'offline', 'sync-off'],
    },
    signedOutBehavior: { control: 'inline-radio', options: ['menu', 'direct'] },
    collapsed: { control: 'boolean' },
    showDownload: { control: 'boolean' },
    startOpen: { control: 'boolean' },
  },
  args: { state: 'synced', collapsed: false, signedOutBehavior: 'menu', showDownload: false, startOpen: false },
} satisfies Meta<typeof UserMenuPrototype>

export default meta
type Story = StoryObj<typeof meta>

const describe = (story: string) => ({ docs: { description: { story } } })

export const Overview: StoryObj = {
  name: '0 · Every state, today vs proposed',
  render: () => <UserMenuOverview />,
  parameters: describe('Each account state with today’s control beside the proposed one, open and collapsed.'),
}

export const SignedInSynced: Story = {
  name: '1 · Signed in, synced',
  args: { state: 'synced', startOpen: true },
  parameters: describe('The avatar carries a green dot; the menu leads with who you are, then sync in words.'),
}

export const SignedInSyncOff: Story = {
  name: '2 · Signed in, sync off',
  args: { state: 'sync-off', startOpen: true },
  parameters: describe('No dot, because sync off is a normal choice. The sync row explains it and offers Turn on.'),
}

export const SignedInOffline: Story = {
  name: '3 · Signed in, offline',
  args: { state: 'offline', startOpen: true },
  parameters: describe('An amber dot on the avatar; the sync row says what will happen and offers Retry.'),
}

export const SignedInConnecting: Story = {
  name: '4 · Signed in, connecting',
  args: { state: 'connecting' },
}

export const SignedOutMenu: Story = {
  name: '5a · Signed out, opens menu',
  args: { state: 'signed-out', signedOutBehavior: 'menu', startOpen: true },
  parameters: describe(
    'The control says "Sign in". Clicking opens a menu with a Sign in button and the settings any user needs (Settings, Language, Help).',
  ),
}

export const SignedOutDirect: Story = {
  name: '5b · Signed out, opens sign-in directly',
  args: { state: 'signed-out', signedOutBehavior: 'direct' },
  parameters: describe('The alternative: "Sign in" goes straight to the sign-in dialog, one click fewer, no menu.'),
}

export const Collapsed: Story = {
  name: '6 · Collapsed sidebar',
  args: { state: 'synced', collapsed: true, startOpen: true },
  parameters: describe('The icon rail shows only the avatar and dot; the menu opens to the side.'),
}

export const Mobile: Story = {
  name: '7 · Mobile',
  args: { state: 'synced' },
  parameters: {
    viewport: { defaultViewport: 'mobile1' },
    ...describe(
      'The drawer footer keeps New Chat; the menu opens as the bottom card. Language and Help open in place.',
    ),
  },
}

export const WebWithDownload: Story = {
  name: '8 · Web build (with app download)',
  args: { state: 'synced', showDownload: true, startOpen: true },
}
