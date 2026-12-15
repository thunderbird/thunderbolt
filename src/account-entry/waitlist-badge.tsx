/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useConfigStore } from '@/api/config-store'
import { isWaitlistBypassed, resolveSsoMode } from '@/lib/auth-mode'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

/** Describes the service's signup policy, independent of the address entered. */
export const WaitlistBadge = () => {
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const { authMode, openSignupEnabled } = useConfigStore((state) => state.config)
  // Before the user chooses a server, email goes to Thunderbolt Cloud.
  const openSignup = cloudUrl && (openSignupEnabled ?? isWaitlistBypassed())
  if (openSignup || resolveSsoMode(authMode)) {
    return null
  }

  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-cyan-500/15 px-2 max-md:px-1.5 py-0.5 text-xs font-medium leading-4 text-cyan-900 dark:text-cyan-300">
      <Trans>Waitlist</Trans>
    </span>
  )
}
