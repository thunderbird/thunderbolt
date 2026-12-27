/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useConfigStore } from '@/api/config-store'
import { resolveSsoMode } from '@/lib/auth-mode'
import { thunderboltCloudUrl } from '@/lib/constants'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

/** Describes the service's signup policy, independent of the address entered. */
export const WaitlistBadge = () => {
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const { authMode, openSignupEnabled } = useConfigStore((state) => state.config)
  // Only Cloud has a known default when an older server omits its signup policy.
  const usesCloud = !cloudUrl || cloudUrl === thunderboltCloudUrl
  const waitlisted = openSignupEnabled === undefined ? usesCloud : !openSignupEnabled
  if (!waitlisted || resolveSsoMode(authMode)) {
    return null
  }

  return (
    <span className="inline-flex shrink-0 items-center rounded-full bg-cyan-500/15 px-2 max-md:px-1.5 py-0.5 text-xs font-medium leading-4 text-cyan-900 dark:text-cyan-300">
      <Trans>Waitlist</Trans>
    </span>
  )
}
