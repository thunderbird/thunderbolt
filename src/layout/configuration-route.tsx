/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { selectMinimalMode } from '@/api/config-store'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { Navigate, Outlet } from 'react-router'

/**
 * Guards configuration pages that live outside Settings (Agents, Skills). Minimal mode hides
 * them along with Settings, so a deep link returns to the chat home, as `SettingsLayout` does.
 */
export const ConfigurationRoute = () => {
  const minimalMode = useConfigCapability(selectMinimalMode)
  return minimalMode ? <Navigate to="/chats/new" replace /> : <Outlet />
}
