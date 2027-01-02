/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import { Trans } from '@lingui/react/macro'
import { useUsageRequestState } from './use-usage-request-state'

type RequestProps = { cloudUrl: string; userId: string; reached: boolean }

const MemberRequest = ({ cloudUrl, userId, reached }: RequestProps) => {
  const { status, sending, send, failed, belowLimit } = useUsageRequestState(cloudUrl, userId, reached)

  if (status === 'pending') {
    return (
      <p role="status" className="text-sm">
        <Trans>Request sent</Trans>
      </p>
    )
  }
  if (belowLimit && status !== 'available') {
    return (
      <p role="status" className="text-sm">
        <Trans>You're below your limit again.</Trans>
      </p>
    )
  }
  if (status !== 'available') {
    return null
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={sending} onClick={() => send()}>
        <Trans>Ask for more</Trans>
      </Button>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Couldn't send your request. Try again.</Trans>
        </p>
      )}
    </>
  )
}

export const UsageRequest = ({ reached = true }: { reached?: boolean }) => {
  const { data: session } = useAuth().useSession()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const user = session?.user
  if (!user || user.isAnonymous) {
    return null
  }

  return (
    <MemberRequest key={JSON.stringify([cloudUrl, user.id])} cloudUrl={cloudUrl} userId={user.id} reached={reached} />
  )
}
