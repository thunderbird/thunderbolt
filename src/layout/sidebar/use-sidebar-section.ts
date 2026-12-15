/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState } from 'react'
import type { SidebarSection } from './types'

/** The sidebar section a route belongs to: `/admin/*`, `/settings/*`, or chats for everything else. */
const sectionForPath = (pathname: string): SidebarSection => {
  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    return 'admin'
  }
  return pathname.startsWith('/settings') ? 'settings' : 'chats'
}

/**
 * `/` always redirects to `/chats/new`, and the sidebar can render on `/` until that lands, so a
 * section picked there belongs to `/chats/new` and must survive the redirect.
 */
const pageForPath = (pathname: string) => (pathname === '/' ? '/chats/new' : pathname)

/**
 * Resolves which sidebar section (Chats, Settings or Admin) is visible.
 *
 * Normally derived from the route (`/settings/*` → settings, `/admin/*` → admin). The nav toggle
 * can override this without navigating — the current page stays until the
 * user picks an entry from the new sidebar. The override is keyed to the page
 * it was set on (`/` counts as `/chats/new`), so navigating to another page
 * invalidates it and the section falls back to being derived from the route.
 */
export const useSidebarSection = (pathname: string) => {
  const [override, setOverride] = useState<{ section: SidebarSection; pathname: string } | null>(null)

  const routeSection = sectionForPath(pathname)
  const page = pageForPath(pathname)
  const activeSection = override?.pathname === page ? override.section : routeSection

  const setActiveSection = (section: SidebarSection) => {
    setOverride(section === routeSection ? null : { section, pathname: page })
  }

  return { activeSection, setActiveSection }
}
