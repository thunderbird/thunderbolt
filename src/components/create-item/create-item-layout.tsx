/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { ReactNode } from 'react'

import { LazyCreateItemHost } from './lazy-create-item-host'

/**
 * The row a quick-create panel slides into, to the right of `children`.
 * `ChatLayout` and `SettingsLayout` each wrap their main column in one; a
 * layout without it has no panel, and opening one there does nothing. In the
 * chat shell it sits inside the chat panel, so the panel opens left of the
 * content-view aside. `/apps/` draws its content view inside the route, so
 * there the panel still opens past it.
 */
export const CreateItemLayout = ({ children }: { children: ReactNode }) => (
  <div data-slot="create-item-layout" className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
    <div className="h-full min-w-0 flex-1 overflow-hidden">{children}</div>
    <LazyCreateItemHost />
  </div>
)
