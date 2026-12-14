/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { AccountEntryForm } from '@/account-entry/account-entry-form'
import { AccountEntryCard } from './account-entry-card'
import { useAccountConnectionState } from './use-account-connection-state'

/** Unified early-access entry point; approved users sign in through the same form. */
export const AccountEntryPage = () => {
  const serverState = useAccountConnectionState()

  return (
    <AccountEntryCard>
      <div className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto px-6 py-8">
        <AccountEntryForm serverState={serverState} embedded={false} />
      </div>
    </AccountEntryCard>
  )
}

export default AccountEntryPage
