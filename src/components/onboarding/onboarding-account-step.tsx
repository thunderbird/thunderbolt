/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AccountEntryForm } from '@/account-entry/account-entry-form'
import { useAccountConnectionState } from '@/account-entry/use-account-connection-state'
import { OnboardingActionButtons } from './onboarding-action-buttons'

type OnboardingAccountStepProps = {
  onBack: () => void
  onOwnAi: () => void
}

export const OnboardingAccountStep = ({ onBack, onOwnAi }: OnboardingAccountStepProps) => {
  const serverState = useAccountConnectionState()
  const back = () => {
    if (!serverState.goBack()) {
      onBack()
    }
  }
  const chooseProvider = () => {
    serverState.leaveSignIn()
    onOwnAi()
  }

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <div className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-6 py-4">
        <AccountEntryForm serverState={serverState} onOwnAi={chooseProvider} explainEndedSession={false} />
      </div>
      <div className="relative flex w-full shrink-0 px-5 pt-2">
        <OnboardingActionButtons onBack={back} backDisabled={serverState.isBusy} />
      </div>
    </div>
  )
}
