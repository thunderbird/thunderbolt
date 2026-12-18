/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { selectMinimalMode } from '@/api/config-store'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { useEffect, useEffectEvent } from 'react'
import { useLocation } from 'react-router'
import { useOpenSettings } from './settings-location'
import { isSettingsPath } from './settings-sections'

/** ⌘, (Ctrl+, elsewhere) opens Settings over the current page, the platform convention. */
export const useSettingsShortcut = () => {
  const openSettings = useOpenSettings()
  const { pathname } = useLocation()
  const minimalMode = useConfigCapability(selectMinimalMode)

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== ',' || !(event.metaKey || event.ctrlKey) || minimalMode || isSettingsPath(pathname)) {
      return
    }
    event.preventDefault()
    openSettings()
  })

  useEffect(() => {
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}
