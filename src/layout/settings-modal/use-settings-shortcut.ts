/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { selectMinimalMode } from '@/api/config-store'
import { useConfigCapability } from '@/hooks/use-config-capability'
import { useEffect, useEffectEvent } from 'react'
import { useOpenSettings, useSettingsLocationContext } from './settings-location'

/** ⌘, (Ctrl+, elsewhere) opens Settings over the current page, the platform convention. */
export const useSettingsShortcut = () => {
  const openSettings = useOpenSettings()
  // The shell renders the page under Settings, so its own location never says Settings is open; the
  // shared context does.
  const { settingsLocation } = useSettingsLocationContext()
  const minimalMode = useConfigCapability(selectMinimalMode)

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== ',' || !(event.metaKey || event.ctrlKey) || minimalMode || settingsLocation) {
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
