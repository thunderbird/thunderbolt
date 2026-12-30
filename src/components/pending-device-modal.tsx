/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans } from '@lingui/react/macro'
import { useRef, useState } from 'react'
import { useMatch } from 'react-router'
import type { Device } from '@/dal'
import { Smartphone } from 'lucide-react'

import { ApproveDeviceDialog } from '@/components/approve-device'
import { RevokeDeviceDialog } from '@/components/revoke-device-dialog'
import { Button } from '@/components/ui/button'
import { ResponsiveModal, ResponsiveModalContent, ResponsiveModalTitle } from '@/components/ui/responsive-modal'
import { IconCircle } from '@/components/onboarding/icon-circle'
import { useApproveDevice } from '@/hooks/use-approve-device'
import { useDeviceKeyTrust } from '@/hooks/use-e2ee-ready'
import { useDenyDevice } from '@/hooks/use-deny-device'
import { usePendingDeviceNotification } from '@/hooks/use-pending-device-notification'
import { useLocalSettingsStore } from '@/stores/local-settings-store'

export const PendingDeviceModal = () => {
  const syncEnabled = useLocalSettingsStore((state) => state.syncEnabled)
  return syncEnabled ? <SyncedPendingDeviceModal /> : null
}

const SyncedPendingDeviceModal = () => {
  const { pendingDeviceToNotify } = usePendingDeviceNotification()
  // Keep the selected device even if a newer request arrives during confirmation.
  const [decision, setDecision] = useState<{ action: 'approve' | 'deny'; device: Device } | null>(null)

  // Escape can arrive before React renders the disabled Cancel button.
  const submitting = useRef(false)
  const approveMutation = useApproveDevice()
  const denyMutation = useDenyDevice()
  const { unverified } = useDeviceKeyTrust()
  // An unverified device can dismiss the prompt and deny the request later in Settings.
  const [dismissedId, setDismissedId] = useState<string | null>(null)
  // Stays closed over the CLI approval dialog on /device and opens once the user leaves.
  const isOnCliApprovalPage = useMatch('/device') !== null

  // Mount only one dialog at a time so the notification can't take focus from a confirmation.
  if (decision) {
    const { device } = decision
    const mutation = decision.action === 'approve' ? approveMutation : denyMutation
    const callbacks = {
      onSuccess: () => setDecision(null),
      onSettled: () => {
        submitting.current = false
      },
    }
    const onOpenChange = (open: boolean) => {
      if (!open && !submitting.current) {
        mutation.reset()
        setDecision(null)
      }
    }

    if (decision.action === 'approve') {
      return (
        <ApproveDeviceDialog
          device={device}
          open
          onOpenChange={onOpenChange}
          onConfirm={(confirmation) => {
            submitting.current = true
            return approveMutation.mutateAsync({ device, confirmation }, callbacks)
          }}
          onDeny={() => setDecision({ action: 'deny', device })}
          isPending={mutation.isPending}
        />
      )
    }

    return (
      <RevokeDeviceDialog
        open
        onOpenChange={onOpenChange}
        onConfirm={() => {
          submitting.current = true
          denyMutation.mutate(device.id, callbacks)
        }}
        isPending={mutation.isPending}
        variant="pending"
        error={denyMutation.error?.message}
      />
    )
  }

  if (!pendingDeviceToNotify) {
    return null
  }

  return (
    <ResponsiveModal
      open={!isOnCliApprovalPage && !(unverified && dismissedId === pendingDeviceToNotify.id)}
      onOpenChange={(open) => !open && unverified && setDismissedId(pendingDeviceToNotify.id)}
      className="sm:min-h-0 sm:h-auto"
      showCloseButton={unverified}
      onInteractOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={(e) => !unverified && e.preventDefault()}
    >
      <ResponsiveModalContent>
        <div className="w-full flex flex-col">
          <div className="text-center space-y-4">
            <IconCircle>
              <Smartphone className="w-8 h-8 text-primary" />
            </IconCircle>
            <ResponsiveModalTitle className="text-2xl font-bold leading-normal">
              <Trans>New device waiting</Trans>
            </ResponsiveModalTitle>
            <p className="text-muted-foreground">
              <Trans>A new device is requesting access to your encrypted data.</Trans>
            </p>

            <div className="flex items-center gap-3 rounded-lg border bg-secondary/50 p-4 text-left">
              <Smartphone className="size-5 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <span className="font-medium truncate">{pendingDeviceToNotify.name}</span>
                <p className="text-sm text-muted-foreground">
                  <Trans>Waiting for approval</Trans>
                </p>
              </div>
            </div>
          </div>

          <div className="pt-5 flex flex-col gap-2">
            {unverified && (
              <p id="pending-device-approve-blocked" className="text-sm text-muted-foreground">
                <Trans>
                  This device can't approve other devices because its encryption keys couldn't be verified. Approve from
                  a device that was trusted before.
                </Trans>
              </p>
            )}
            <Button
              className="w-full"
              disabled={unverified}
              aria-describedby={unverified ? 'pending-device-approve-blocked' : undefined}
              onClick={() => setDecision({ action: 'approve', device: { ...pendingDeviceToNotify } })}
            >
              <Trans>Approve</Trans>
            </Button>
            <Button
              className="w-full"
              variant="ghost"
              onClick={() => setDecision({ action: 'deny', device: pendingDeviceToNotify })}
            >
              <span className="text-destructive">
                <Trans>Deny</Trans>
              </span>
            </Button>
          </div>
        </div>
      </ResponsiveModalContent>
    </ResponsiveModal>
  )
}
