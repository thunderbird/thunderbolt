/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { useSessionEnded } from '@/lib/session-ended'
import { OwnAiOption } from './own-ai-option'
import { AccountEntryContent } from '@/account-entry/account-entry-content'
import type { useAccountConnectionState } from '@/account-entry/use-account-connection-state'

export const AccountEntryForm = ({
  serverState,
  embedded = true,
  onOwnAi,
  explainEndedSession = true,
}: {
  serverState: ReturnType<typeof useAccountConnectionState>
  embedded?: boolean
  onOwnAi?: () => void
  /** Say why the user is signing in when the server ended their session. Onboarding is a first run, so it doesn't. */
  explainEndedSession?: boolean
}) => {
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const sessionEnded = useSessionEnded()
  const { waitlist, isBusy, error } = serverState
  return (
    <AccountEntryContent
      waitlist={waitlist}
      embedded={embedded}
      connectionError={error}
      alternative={onOwnAi && <OwnAiOption onChoose={onOwnAi} disabled={isBusy} />}
      submitDisabled={isBusy}
      allowPasskey={Boolean(cloudUrl)}
      sessionEnded={explainEndedSession ? sessionEnded : null}
    />
  )
}
