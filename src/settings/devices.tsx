/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Smartphone } from 'lucide-react'
import { useDatabase } from '@/contexts'
import { getAllDevices, getPendingDevices, type Device } from '@/dal'
import { getDeviceId } from '@/lib/auth-token'
import { PageHeader } from '@/components/ui/page-header'
import { ApproveDeviceDialog } from '@/components/approve-device'
import { RevokeDeviceDialog } from '@/components/revoke-device-dialog'
import { RemoveBridgeDialog } from '@/components/remove-bridge-dialog'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import type { Formatters } from '@/i18n/format'
import { useFormatters } from '@/i18n/use-formatters'
import { lazy, Suspense, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import { useQuery } from '@powersync/tanstack-react-query'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useApproveDevice } from '@/hooks/use-approve-device'
import { useDeviceKeyTrust } from '@/hooks/use-e2ee-ready'
import { useDenyDevice } from '@/hooks/use-deny-device'
import { useRefreshKeys, useRevokeDevice } from '@/hooks/use-revoke-device'
import { useFinishLockout, useLockoutPending } from '@/hooks/use-lockout-pending'
import { describeRevokeFailure } from '@/services/revoke-failure'
import { useRemoveDevice } from '@/hooks/use-remove-device'
import { useSetDeviceNodeId } from '@/hooks/use-set-device-node-id'
import { useDevicePairing } from '@/hooks/use-device-pairing'
import { encodePairingTicket } from '@/lib/pairing-ticket'
import {
  SettingsPageShell,
  SettingsSection,
  SettingsSections,
  settingsGroupClass,
  settingsRowBoxClass,
  settingsRowDescriptionClass,
  settingsRowTitleClass,
} from '@/components/settings/settings-list'
import { cn } from '@/lib/utils'

const DeviceQrCode = lazy(() => import('@/components/device-qr-code'))
const SetNodeIdDialog = lazy(() => import('@/components/set-node-id-dialog'))

type ConfirmationTarget = ({ action: 'approve'; device: Device } | { action: 'deny' | 'remove' | 'revoke' }) & {
  deviceId: string
}

/** One device inside a settings group; the group draws the card and the dividers between rows. */
const DeviceRow = ({ children }: { children: ReactNode }) => (
  <li data-slot="device-row" className={cn('flex flex-col justify-center gap-3', settingsRowBoxClass)}>
    {children}
  </li>
)

/** An inset panel under a device's main line, for its pairing identity or a warning. */
const DeviceInset = ({ className, children }: { className?: string; children: ReactNode }) => (
  <div className={cn('flex flex-col gap-3 rounded-md bg-muted/50 p-3', className)}>{children}</div>
)

/** The list of device rows, drawn as one card divided by hairlines. */
const DeviceGroup = ({ children }: { children: ReactNode }) => (
  <ul data-slot="settings-group" className={settingsGroupClass}>
    {children}
  </ul>
)

/** Muted status pill next to a device name (Bridge / This device / Revoked). */
const DeviceBadge = ({ children }: { children: ReactNode }) => (
  <span className="shrink-0 rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">{children}</span>
)

/** Whether a device-id mutation is currently in flight for this specific device. */
const isMutatingDevice = (mutation: { isPending: boolean; variables: string | undefined }, deviceId: string) =>
  mutation.isPending && mutation.variables === deviceId

/** A revoked device lingers in the list for a day so the revocation is visible. */
const revokedDeviceVisibilityMs = 24 * 60 * 60 * 1000

const formatLastSeen = (formatters: Formatters, ts: string | null): string =>
  ts == null ? '—' : formatters.relativeTime(ts)

type PendingDeviceRowProps = {
  device: Device
  isApprovePending: boolean
  isApprovingThisDevice: boolean
  isDenyPending: boolean
  isDenyingThisDevice: boolean
  /** This device's account key is unverified, so it must not approve anyone. */
  approveBlocked: boolean
  onApprove: () => void
  onDeny: () => void
}

/** A device awaiting approval, with its deny/approve actions. */
const PendingDeviceRow = ({
  device,
  isApprovePending,
  isApprovingThisDevice,
  isDenyPending,
  isDenyingThisDevice,
  approveBlocked,
  onApprove,
  onDeny,
}: PendingDeviceRowProps) => {
  const { t } = useLingui()
  const deviceName = device.name
  const blockedReasonId = `approve-blocked-${device.id}`

  return (
    <DeviceRow>
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 flex-1">
          <p className={cn('truncate', settingsRowTitleClass)}>{device.name}</p>
          <p className={settingsRowDescriptionClass}>
            <Trans>Waiting for approval</Trans>
          </p>
          {approveBlocked && (
            <p id={blockedReasonId} className={cn('mt-1', settingsRowDescriptionClass)}>
              <Trans>
                This device can't approve other devices because its encryption keys couldn't be verified. Approve from a
                device that was trusted before.
              </Trans>
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2 md:flex md:shrink-0">
          <Button
            variant="outline"
            size="sm"
            aria-label={t`Deny ${deviceName}`}
            onClick={onDeny}
            disabled={isDenyPending}
            isLoading={isDenyingThisDevice}
            loadingLabel={t`Denying…`}
          >
            <Trans>Deny</Trans>
          </Button>
          <Button
            size="sm"
            aria-label={t`Approve ${deviceName}`}
            aria-describedby={approveBlocked ? blockedReasonId : undefined}
            onClick={onApprove}
            disabled={isApprovePending || approveBlocked}
            isLoading={isApprovingThisDevice}
            loadingLabel={t`Approving…`}
          >
            <Trans>Approve</Trans>
          </Button>
        </div>
      </div>
    </DeviceRow>
  )
}

type TrustedDeviceRowProps = {
  device: Device
  isCurrent: boolean
  isQrVisible: boolean
  isRevokePending: boolean
  isRevokingThisDevice: boolean
  isRemovePending: boolean
  isRemovingThisDevice: boolean
  /** Revoked, but the AK rotation that locks it out never landed (THU-887). */
  isAwaitingLockout: boolean
  isFinishingLockout: boolean
  onRevoke: () => void
  onRemove: () => void
  onFinishLockout: () => void
  onToggleQr: () => void
  onOpenPairingDialog: () => void
}

/** A trusted (or recently revoked) device with its badges, actions, and pairing identity. */
const TrustedDeviceRow = ({
  device,
  isCurrent,
  isQrVisible,
  isRevokePending,
  isRevokingThisDevice,
  isRemovePending,
  isRemovingThisDevice,
  isAwaitingLockout,
  isFinishingLockout,
  onRevoke,
  onRemove,
  onFinishLockout,
  onToggleQr,
  onOpenPairingDialog,
}: TrustedDeviceRowProps) => {
  const { t } = useLingui()
  const formatters = useFormatters()
  const deviceName = device.name
  const lastSeen = formatLastSeen(formatters, device.lastSeen)
  const isRevoked = device.revokedAt != null
  const isBridge = device.deviceType === 'bridge'
  const isCli = device.deviceType === 'cli'
  const supportsPairing = device.deviceType === null || device.deviceType === 'normal' || isBridge
  const pairingPanelId = `device-pairing-${device.id}`
  return (
    <DeviceRow>
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className={cn('min-w-0 truncate', settingsRowTitleClass)}>{device.name}</p>
            {isBridge && (
              <DeviceBadge>
                <Trans>Bridge</Trans>
              </DeviceBadge>
            )}
            {isCli && (
              <DeviceBadge>
                <Trans>CLI</Trans>
              </DeviceBadge>
            )}
            {isCli && !isRevoked && (
              <DeviceBadge>
                <Trans>Active</Trans>
              </DeviceBadge>
            )}
            {isCurrent && (
              <DeviceBadge>
                <Trans>This device</Trans>
              </DeviceBadge>
            )}
            {isRevoked && (
              <DeviceBadge>
                <Trans>Revoked</Trans>
              </DeviceBadge>
            )}
          </div>
          <p className={settingsRowDescriptionClass}>
            {isRevoked && isBridge
              ? t`No longer accepts device connections`
              : isBridge
                ? t`Accepts connections from your devices`
                : t`Last seen ${lastSeen}`}
          </p>
        </div>
        <div className="grid grid-cols-1 md:shrink-0">
          {!isRevoked && !isCurrent && (
            <Button
              variant="outline"
              size="sm"
              aria-label={t`Revoke ${deviceName}`}
              onClick={onRevoke}
              disabled={isRevokePending}
              isLoading={isRevokingThisDevice}
              loadingLabel={t`Revoking…`}
            >
              <Trans>Revoke</Trans>
            </Button>
          )}
          {isRevoked && isBridge && (
            <Button
              variant="outline"
              size="sm"
              onClick={onRemove}
              disabled={isRemovePending}
              isLoading={isRemovingThisDevice}
              loadingLabel={t`Removing…`}
            >
              <Trans>Remove</Trans>
            </Button>
          )}
        </div>
      </div>

      {/*
        Revoked, but the rotation that makes its account key worthless never
        landed (THU-887). The "Revoked" badge above is, on its own, the lie this
        ticket is about — so say what is still true and offer the one action that
        fixes it. Every device on the account sees this, because the server
        derives it rather than the client that failed remembering it.
      */}
      {isAwaitingLockout && (
        <DeviceInset className="bg-destructive/10">
          <p className="text-sm text-destructive" role="alert">
            <Trans>
              This device lost access, but your account key was not replaced — so it can still read data it already has,
              and anything written since. Finish securing your account to lock it out.
            </Trans>
          </p>
          <div className="grid grid-cols-1 md:flex md:justify-end">
            <Button
              variant="outline"
              size="sm"
              aria-label={t`Finish securing after revoking ${deviceName}`}
              onClick={onFinishLockout}
              disabled={isFinishingLockout}
              isLoading={isFinishingLockout}
              loadingLabel={t`Securing…`}
            >
              <Trans>Finish securing</Trans>
            </Button>
          </div>
        </DeviceInset>
      )}

      {!isRevoked && supportsPairing && (
        <DeviceInset>
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="text-xs font-medium text-foreground">
                <Trans>Pairing identity</Trans>
              </p>
              <p className="break-all font-mono text-xs text-muted-foreground">{device.nodeId ?? t`Not configured`}</p>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:flex md:shrink-0">
              {device.nodeId && (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={isQrVisible ? t`Hide QR code for ${deviceName}` : t`Show QR code for ${deviceName}`}
                  aria-expanded={isQrVisible}
                  aria-controls={pairingPanelId}
                  onClick={onToggleQr}
                >
                  {isQrVisible ? <Trans>Hide QR</Trans> : <Trans>Show QR</Trans>}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                aria-label={device.nodeId ? t`Update pairing for ${deviceName}` : t`Set up pairing for ${deviceName}`}
                onClick={onOpenPairingDialog}
              >
                {device.nodeId ? <Trans>Update pairing</Trans> : <Trans>Set up pairing</Trans>}
              </Button>
            </div>
          </div>
          {device.nodeId && isQrVisible && (
            <div id={pairingPanelId} className="flex justify-center md:justify-start">
              <Suspense
                fallback={
                  <p className="text-xs text-muted-foreground">
                    <Trans>Loading code…</Trans>
                  </p>
                }
              >
                <DeviceQrCode value={encodePairingTicket({ nodeId: device.nodeId, name: device.name })} />
              </Suspense>
            </div>
          )}
        </DeviceInset>
      )}
    </DeviceRow>
  )
}

/** The trusted-device list; titled only when pending approvals sit above it and the two need telling apart. */
const TrustedDevicesSection = ({ showTitle, children }: { showTitle: boolean; children: ReactNode }) => {
  const { t } = useLingui()
  if (!showTitle) {
    return <DeviceGroup>{children}</DeviceGroup>
  }
  return (
    <SettingsSection title={t`Trusted devices`}>
      <DeviceGroup>{children}</DeviceGroup>
    </SettingsSection>
  )
}

export default function DevicesSettingsPage() {
  const { i18n, t } = useLingui()
  const db = useDatabase()
  const currentDeviceId = getDeviceId()
  const { data: devices = [], isLoading } = useQuery({
    queryKey: ['devices'],
    query: toCompilableQuery(getAllDevices(db)),
  })
  const { data: pendingDevices = [] } = useQuery({
    queryKey: ['pending-devices'],
    query: toCompilableQuery(getPendingDevices(db)),
  })
  const [confirmationTarget, setConfirmationTarget] = useState<ConfirmationTarget | null>(null)

  const awaitingLockout = useLockoutPending()
  const finishLockoutMutation = useFinishLockout()
  const { unverified } = useDeviceKeyTrust()

  const visibleDevices = devices.filter((d) => {
    if (d.revokedAt != null) {
      // The visibility window is cosmetic tidying, and it used to dispose of the
      // evidence: a device whose lockout rotation never landed still holds a
      // usable account key, so hiding it would hide the one thing the user needs
      // to act on (THU-887). It stays until the rotation actually happens.
      return (
        awaitingLockout.deviceIds.has(d.id) || Date.now() - new Date(d.revokedAt).getTime() < revokedDeviceVisibilityMs
      )
    }
    return !!d.trusted
  })

  const revokeMutation = useRevokeDevice()
  const refreshKeysMutation = useRefreshKeys()
  const removeMutation = useRemoveDevice()
  const denyMutation = useDenyDevice()
  const approveMutation = useApproveDevice()
  const setNodeIdMutation = useSetDeviceNodeId()
  const pairing = useDevicePairing()

  const dialogDevice = devices.find((d) => d.id === pairing.dialogFor) ?? null
  const revokeDevice =
    confirmationTarget?.action === 'revoke'
      ? devices.find((device) => device.id === confirmationTarget.deviceId)
      : undefined
  const confirmSetNodeId = async (nodeId: string) => {
    if (!pairing.dialogFor) {
      return
    }
    await setNodeIdMutation.mutateAsync({ deviceId: pairing.dialogFor, nodeId })
    pairing.closeDialog()
  }

  /** Runs the confirmed action's mutation against the pending target, closing the dialog on success.
   *  The action guard makes a stale dialog's confirm a no-op if the target changed under it. */
  /**
   * The action currently in flight, claimed SYNCHRONOUSLY.
   *
   * `isPending` already disables the confirm button, and it is not enough:
   * `mutate()` returns before TanStack's observer notification, the React
   * render and the commit that actually puts `disabled` on the DOM node, so two
   * clicks inside that window both see an enabled button. A ref is written in
   * the same task as the first click, so the second one sees it. A human
   * double-click usually loses that race; an automated one, or a main thread
   * busy rendering a long device list, wins it.
   *
   * Starting a revoke twice is not harmless: the second run's revoke call is
   * idempotent and succeeds, its rotation then 403s on key material the first
   * run already replaced, and that pair is indistinguishable from a genuinely
   * half-finished lockout — so the dialog tells the user their account key was
   * never replaced when it was.
   */
  const inFlightAction = useRef<string | null>(null)

  const confirmPendingAction = (
    action: ConfirmationTarget['action'],
    mutation: {
      mutate: (deviceId: string, options: { onSuccess: () => void; onSettled: () => void }) => void
    },
  ) => {
    if (confirmationTarget?.action !== action) {
      return
    }
    const claim = `${action}:${confirmationTarget.deviceId}`
    if (inFlightAction.current === claim) {
      return
    }
    inFlightAction.current = claim
    mutation.mutate(confirmationTarget.deviceId, {
      onSuccess: () => setConfirmationTarget(null),
      // Released on settle, not on success: a failure leaves the dialog open as
      // the retry affordance, and a claim that outlived it would make that
      // button dead.
      onSettled: () => {
        inFlightAction.current = null
      },
    })
  }

  const hasPendingDevices = pendingDevices.length > 0

  /**
   * The revoke failure, scoped to the device the dialog is currently about.
   * Scoping by `variables` rather than resetting the mutation on open gets the
   * same staleness protection per-device instead of globally, and also covers
   * dismissing the dialog mid-flight — where a reset-on-open would have dropped
   * the failure that arrived afterwards.
   */
  const revokeFailure =
    revokeMutation.error && revokeMutation.variables === confirmationTarget?.deviceId
      ? describeRevokeFailure(revokeMutation.error)
      : null

  return (
    <SettingsPageShell>
      <PageHeader title={t`Devices`} />
      <SettingsSections>
        {removeMutation.error && (
          <p className="text-sm text-destructive" role="alert">
            {removeMutation.error.message}
          </p>
        )}

        {/* Without this, a failed fetch is indistinguishable from "nothing owed"
          — the page would quietly claim every revoked device is locked out. */}
        {awaitingLockout.error && (
          <p className="text-sm text-destructive" role="alert">
            <Trans>Could not check whether a removed device still holds your account key. Reload to try again.</Trans>
          </p>
        )}

        {/* The lockout retry has no dialog of its own, so its failure surfaces here. */}
        {finishLockoutMutation.error && (
          <p className="text-sm text-destructive" role="alert">
            {i18n._(describeRevokeFailure(finishLockoutMutation.error).message)}
          </p>
        )}

        {hasPendingDevices && (
          <SettingsSection title={t`Pending approvals`}>
            <DeviceGroup>
              {pendingDevices.map((device) => (
                <PendingDeviceRow
                  key={device.id}
                  device={device}
                  isApprovePending={approveMutation.isPending}
                  isApprovingThisDevice={
                    approveMutation.isPending && approveMutation.variables?.device.id === device.id
                  }
                  isDenyPending={denyMutation.isPending}
                  isDenyingThisDevice={isMutatingDevice(denyMutation, device.id)}
                  approveBlocked={unverified}
                  onApprove={() =>
                    setConfirmationTarget({ action: 'approve', deviceId: device.id, device: { ...device } })
                  }
                  onDeny={() => setConfirmationTarget({ action: 'deny', deviceId: device.id })}
                />
              ))}
            </DeviceGroup>
          </SettingsSection>
        )}

        {isLoading ? (
          <p className="text-muted-foreground py-4">
            <Trans>Loading devices…</Trans>
          </p>
        ) : visibleDevices.length === 0 ? (
          <EmptyState
            icon={Smartphone}
            title={t`No devices yet`}
            description={t`Sign in with sync to see your devices here.`}
          />
        ) : (
          <TrustedDevicesSection showTitle={hasPendingDevices}>
            {visibleDevices.map((device) => (
              <TrustedDeviceRow
                key={device.id}
                device={device}
                isCurrent={device.id === currentDeviceId}
                isQrVisible={pairing.qrFor === device.id}
                isRevokePending={revokeMutation.isPending}
                isRevokingThisDevice={isMutatingDevice(revokeMutation, device.id)}
                isRemovePending={removeMutation.isPending}
                isRemovingThisDevice={isMutatingDevice(removeMutation, device.id)}
                isAwaitingLockout={awaitingLockout.deviceIds.has(device.id)}
                isFinishingLockout={finishLockoutMutation.isPending}
                onRevoke={() => setConfirmationTarget({ action: 'revoke', deviceId: device.id })}
                onRemove={() => setConfirmationTarget({ action: 'remove', deviceId: device.id })}
                onFinishLockout={() => finishLockoutMutation.mutate()}
                onToggleQr={() => pairing.toggleQr(device.id)}
                onOpenPairingDialog={() => pairing.openDialog(device.id)}
              />
            ))}
          </TrustedDevicesSection>
        )}
      </SettingsSections>

      <ApproveDeviceDialog
        device={confirmationTarget?.action === 'approve' ? confirmationTarget.device : null}
        open={confirmationTarget?.action === 'approve'}
        onOpenChange={(open) => !open && setConfirmationTarget(null)}
        onConfirm={async (confirmation) => {
          if (confirmationTarget?.action !== 'approve') {
            return
          }
          await approveMutation.mutateAsync({ device: confirmationTarget.device, confirmation })
          setConfirmationTarget(null)
        }}
        onDeny={() => {
          if (confirmationTarget?.action === 'approve') {
            setConfirmationTarget({ action: 'deny', deviceId: confirmationTarget.device.id })
          }
        }}
        isPending={approveMutation.isPending}
      />

      <RevokeDeviceDialog
        open={confirmationTarget?.action === 'revoke'}
        onOpenChange={(open) => !open && setConfirmationTarget(null)}
        onConfirm={() => confirmPendingAction('revoke', revokeMutation)}
        isPending={revokeMutation.isPending}
        variant={revokeDevice?.deviceType === 'cli' ? 'cli' : 'trusted'}
        error={revokeFailure && i18n._(revokeFailure.message)}
        errorAction={
          revokeFailure?.action === 'refreshKeys' ? (
            // The revoke NEVER refreshes keys as a silent side effect (THU-872)
            // — adopting a server-supplied account key inside an emergency cut
            // is exactly the dependency THU-887 removed. One explicit action:
            // refresh (witness-gated), then retry the same revoke.
            <div className="flex flex-col gap-1">
              <Button
                variant="outline"
                size="sm"
                isLoading={refreshKeysMutation.isPending}
                loadingLabel={t`Refreshing keys…`}
                onClick={() =>
                  refreshKeysMutation.mutate(undefined, {
                    onSuccess: () => confirmPendingAction('revoke', revokeMutation),
                  })
                }
              >
                <Trans>Refresh keys and retry</Trans>
              </Button>
              {refreshKeysMutation.error && (
                <p className="text-xs text-destructive" role="alert">
                  {refreshKeysMutation.error.message}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                <Trans>
                  Another device changed the account keys. Refreshing fetches the current key, then the revoke runs
                  again.
                </Trans>
              </p>
            </div>
          ) : revokeFailure?.action === 'phraseChange' ? (
            // A link, not a sentence: the section lives in Settings →
            // Preferences → Data, so naming it in prose leaves the user to find
            // it. The cost is stated because it is irreversible — the phrase
            // they hold today stops working.
            <div className="flex flex-col gap-1">
              <Button variant="outline" size="sm" asChild>
                <Link to="/settings/preferences">
                  <Trans>Change recovery phrase</Trans>
                </Link>
              </Button>
              <p className="text-xs text-muted-foreground">
                <Trans>
                  This replaces your 24-word phrase. The one you have now will stop working, and you will need to save
                  the new one.
                </Trans>
              </p>
            </div>
          ) : null
        }
      />

      <RevokeDeviceDialog
        open={confirmationTarget?.action === 'deny'}
        onOpenChange={(open) => !open && setConfirmationTarget(null)}
        onConfirm={() => confirmPendingAction('deny', denyMutation)}
        isPending={denyMutation.isPending}
        variant="pending"
        error={
          denyMutation.error && denyMutation.variables === confirmationTarget?.deviceId
            ? denyMutation.error.message
            : null
        }
      />

      <RemoveBridgeDialog
        open={confirmationTarget?.action === 'remove'}
        onOpenChange={(open) => !open && setConfirmationTarget(null)}
        onConfirm={() => confirmPendingAction('remove', removeMutation)}
        isPending={removeMutation.isPending}
      />

      {dialogDevice && (
        <Suspense fallback={null}>
          <SetNodeIdDialog
            key={dialogDevice.id}
            open
            onOpenChange={(open) => !open && pairing.closeDialog()}
            deviceName={dialogDevice.name}
            onConfirm={confirmSetNodeId}
            isPending={setNodeIdMutation.isPending}
          />
        </Suspense>
      )}
    </SettingsPageShell>
  )
}
