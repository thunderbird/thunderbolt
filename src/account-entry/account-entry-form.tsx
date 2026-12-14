/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { thunderboltCloudUrl } from '@/lib/constants'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { OwnAiOption } from './own-ai-option'
import { AccountEntryContent } from '@/account-entry/account-entry-content'
import type { useAccountConnectionState } from '@/account-entry/use-account-connection-state'

export const AccountEntryForm = ({
  serverState,
  embedded = true,
  onOwnAi,
}: {
  serverState: ReturnType<typeof useAccountConnectionState>
  embedded?: boolean
  onOwnAi?: () => void
}) => {
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const { waitlist, isBusy, error } = serverState
  return (
    <AccountEntryContent
      waitlist={waitlist}
      embedded={embedded}
      connectionError={error}
      alternative={onOwnAi && <OwnAiOption onChoose={onOwnAi} disabled={isBusy} />}
      submitDisabled={isBusy}
      allowPasskey={cloudUrl === thunderboltCloudUrl}
    />
  )
}
