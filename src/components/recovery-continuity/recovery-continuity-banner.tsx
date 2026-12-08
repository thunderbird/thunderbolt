/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Button } from '@/components/ui/button'
import { GradientCircleCheck } from '@/components/ui/gradient-circle-check'
import { TopBanner } from '@/components/ui/top-banner'
import { Trans, useLingui } from '@lingui/react/macro'
import { Info, ShieldAlert, WifiOff, X } from 'lucide-react'
import { useNavigate } from 'react-router'
import { useRecoveryContinuity, type RecoveryContinuityContextValue } from './recovery-continuity-provider'

type BannerKind = 'warning' | 'offline' | 'updatedHere' | 'updatedElsewhere'

/** Which banner shows, if any. It covers only the phrase; the passkey's status lives in the Preferences card. */
const bannerKind = ({ status, notice, deviceTrusted }: RecoveryContinuityContextValue): BannerKind | null => {
  if (deviceTrusted && (notice === 'updatedHere' || notice === 'updatedElsewhere')) {
    return notice
  }
  return status === 'warning' || status === 'offline' ? status : null
}

/** Whether `RecoveryContinuityBanner` shows, for the column that places it. */
export const useRecoveryContinuityBannerShows = () => bannerKind(useRecoveryContinuity()) !== null

/**
 * A compact strip across the top of the content column while this trusted
 * device can update a recovery phrase that has no continuity seal, and for the
 * session's phrase-update notices. It is not modal and takes no focus; its
 * action opens the phrase-change dialogs in place. It cannot be dismissed while
 * the update is still needed.
 */
export const RecoveryContinuityBanner = () => {
  const { t } = useLingui()
  const navigate = useNavigate()
  const continuity = useRecoveryContinuity()
  const kind = bannerKind(continuity)
  if (!kind) {
    return null
  }

  const label = t`Security notice`
  const dismiss = (
    <Button variant="ghost" size="icon-sm" onClick={continuity.dismissNotice} aria-label={t`Dismiss`}>
      <X className="size-[var(--icon-size-sm)]" aria-hidden />
    </Button>
  )

  if (kind === 'updatedHere') {
    return (
      <TopBanner
        label={label}
        icon={<GradientCircleCheck className="size-[var(--icon-size-default)]" />}
        title={<Trans>Recovery phrase updated.</Trans>}
        description={<Trans>Your new phrase is the only one that works now. Keep it somewhere safe.</Trans>}
        actions={dismiss}
      />
    )
  }

  if (kind === 'updatedElsewhere') {
    return (
      <TopBanner
        label={label}
        icon={<Info className="size-[var(--icon-size-default)] text-muted-foreground" aria-hidden />}
        title={<Trans>Your recovery phrase was updated on another device.</Trans>}
        description={
          <Trans>Use the new phrase you saved there; the old one no longer works. Not you? Review your devices.</Trans>
        }
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => navigate('/settings/devices')}>
              <Trans>Review devices</Trans>
            </Button>
            {dismiss}
          </>
        }
      />
    )
  }

  const online = kind === 'warning'
  return (
    <TopBanner
      label={label}
      compact={online}
      icon={
        online ? (
          <ShieldAlert className="size-[var(--icon-size-default)] text-warning" aria-hidden />
        ) : (
          <WifiOff className="size-[var(--icon-size-default)] text-warning" aria-hidden />
        )
      }
      title={<Trans>Update your recovery phrase.</Trans>}
      description={
        online ? (
          <Trans>
            It was created before a security update. A new phrase lets recovery confirm your keys are yours.
          </Trans>
        ) : (
          <Trans>You're offline. You can update it once you reconnect.</Trans>
        )
      }
      actions={
        <Button size="sm" disabled={!online} onClick={() => void continuity.start()}>
          <Trans>Update now</Trans>
        </Button>
      }
    />
  )
}
