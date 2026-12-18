/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { agentFrameClass } from './agent-frame'
import { MobileBrowserBanner } from './mobile-browser-banner'
import { MobileBrowserBar } from './mobile-browser-bar'

const noop = () => {}

/** A phone-sized stand-in for the browser panel: the bar, the page, and whatever floats over its bottom edge. */
const Phone = ({ bar, framed = false, children }: { bar: ReactNode; framed?: boolean; children?: ReactNode }) => (
  <div className="relative flex h-[760px] w-[390px] flex-col overflow-hidden border bg-background">
    {bar}
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className={cn('flex min-h-0 flex-1 flex-col', framed && agentFrameClass)}>
        <div className="flex-1 bg-white p-5 text-neutral-900">{children}</div>
      </div>
    </div>
  </div>
)

const Article = () => (
  <>
    <p className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Field notes</p>
    <h1 className="mt-3 font-serif text-3xl font-bold leading-tight">Why the ocean looks blue from above</h1>
    <p className="mt-3 text-sm text-neutral-500">December 18, 2026 · 6 min read</p>
    <p className="mt-4 font-serif text-base leading-relaxed">
      Water absorbs red light a little more strongly than blue. Over a few meters the difference is invisible, but
      across the depth of the open ocean it adds up.
    </p>
  </>
)

const Plans = () => (
  <>
    <p className="text-xs font-semibold text-neutral-500">Northwind Cloud</p>
    <h1 className="mt-2 text-2xl font-bold">Plans and pricing</h1>
    {['Starter', 'Pro', 'Business'].map((plan) => (
      <div key={plan} className="mt-3 rounded-xl border border-neutral-200 p-3">
        <p className="font-semibold">{plan}</p>
        <p className="text-sm text-neutral-500">[PRICE] per month</p>
      </div>
    ))}
  </>
)

const meta = {
  title: 'Pages/MobileBrowser',
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          'The Android in-app browser: a top bar, a ring around a page the agent is driving, and a banner floating over the bottom edge. The page itself is a native view in the app, so the ring is padding and the banner crops the page above it.',
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const bar = (overrides: Partial<Parameters<typeof MobileBrowserBar>[0]> = {}) => (
  <MobileBrowserBar
    title="Why the ocean looks blue from above"
    host="fieldnotes.org"
    secure
    tabCount={3}
    picking={false}
    pickDisabled={false}
    onClose={noop}
    onEditAddress={noop}
    onTogglePicker={noop}
    onShowTabs={noop}
    onShowMenu={noop}
    {...overrides}
  />
)

export const Default: Story = {
  render: () => (
    <Phone bar={bar()}>
      <Article />
    </Phone>
  ),
}

export const AgentBrowsing: Story = {
  render: () => (
    <Phone bar={bar({ title: 'Plans and pricing', host: 'northwind.example', tabCount: 4, pickDisabled: true })} framed>
      <Plans />
      <MobileBrowserBanner kind="agent" detail="Comparing plan pricing" onTakeOver={noop} onStop={noop} />
    </Phone>
  ),
}

export const SelectElement: Story = {
  render: () => (
    <Phone bar={bar({ picking: true })}>
      <Article />
      <MobileBrowserBanner kind="select" onCancel={noop} />
    </Phone>
  ),
}

export const Paused: Story = {
  render: () => (
    <Phone bar={bar({ title: 'Plans and pricing', host: 'northwind.example', tabCount: 4 })}>
      <Plans />
      <MobileBrowserBanner kind="paused" onResume={noop} />
    </Phone>
  ),
}
