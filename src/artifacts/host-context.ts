/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getActiveLocale } from '@/i18n/active-locale'
import { getPlatform, isDesktop } from '@/lib/platform'
import type { EspHostContext } from '@shared/embedded-surface-protocol'

/** The host state an artifact is told at the handshake. An artifact renders on white, so only the app theme is informational. */
export const getArtifactHostContext = (): EspHostContext => {
  const platform = getPlatform()
  return {
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    locale: getActiveLocale(),
    platform: platform === 'ios' || platform === 'android' ? platform : isDesktop() ? 'desktop' : 'web',
  }
}
