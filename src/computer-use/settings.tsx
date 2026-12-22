/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState, useTransition, type FormEvent } from 'react'
import { Trans, useLingui } from '@lingui/react/macro'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { SectionCard } from '@/components/ui/section-card'
import { isMacDesktop, isTauriDesktop } from '@/lib/platform'
import {
  connectComputerUse,
  connectInstalledComputerUse,
  disconnectComputerUse,
  useComputerUseStore,
} from './connection'

/** Explicit per-app-session connection. No credentials are saved to localStorage, sync or chat. */
export const ComputerUseSettings = () => {
  const { t } = useLingui()
  const connection = useComputerUseStore((state) => state.connection)
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()
  if (!isTauriDesktop()) {
    return null
  }
  const connect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const form = event.currentTarget
    setError('')
    startTransition(async () => {
      try {
        await connectComputerUse(
          String(data.get('origin')).trim(),
          String(data.get('token')).trim(),
          String(data.get('ca')).trim(),
        )
        form.reset()
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error))
      }
    })
  }
  const connectInstalled = () => {
    setError('')
    startTransition(async () => {
      try {
        await connectInstalledComputerUse()
      } catch (error) {
        setError(error instanceof Error ? error.message : String(error))
      }
    })
  }
  const disconnect = () => {
    setError('')
    startTransition(async () => {
      try {
        await disconnectComputerUse()
      } catch {
        setError(t`Could not disconnect the controller. Quit Thunderbolt to end the connection.`)
      }
    })
  }
  return (
    <SectionCard title={t`Local computer use (experimental)`}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">
          <Trans>
            Connect to NVIDIA NOCA’s local computer controller to let the built-in agent inspect windows and propose
            clicks, typing, and other UI actions. Every operation requires your approval. Screenshots and accessibility
            data may be sent to your chosen model and saved in the chat. Use a test window without secrets.
          </Trans>
        </p>
        {connection ? (
          <div className="flex flex-col gap-3" role="status">
            <p className="text-sm">
              <Trans>Connected to {connection.origin} for this app session.</Trans>
            </p>
            <Button type="button" variant="outline" onClick={disconnect} disabled={pending}>
              <Trans>Disconnect computer use</Trans>
            </Button>
          </div>
        ) : (
          <form onSubmit={connect} className="flex flex-col gap-3" aria-label={t`Connect local computer controller`}>
            <p className="text-sm text-muted-foreground">
              <Trans>
                Start the NOCA computer controller locally with its authorized token and HTTPS certificate first.
                Thunderbolt does not install the service or grant operating system permissions.
              </Trans>
            </p>
            {isMacDesktop() && (
              <div className="flex flex-col gap-2">
                <Button type="button" onClick={connectInstalled} disabled={pending}>
                  {pending ? <Trans>Connecting…</Trans> : <Trans>Connect to installed NOCA</Trans>}
                </Button>
                <p className="text-xs text-muted-foreground">
                  <Trans>
                    Uses the setup helper’s existing token and CA certificate directly on this Mac. Neither is copied
                    into Thunderbolt’s webview or synced settings. Disconnect ends this session. For another controller,
                    connect manually below.
                  </Trans>
                </p>
              </div>
            )}
            <label className="flex flex-col gap-1 text-sm font-medium">
              <Trans>Controller HTTPS URL</Trans>
              <Input name="origin" type="url" defaultValue="https://localhost:8000" required autoComplete="off" />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              <Trans>Controller bearer token</Trans>
              <Input name="token" type="password" required autoComplete="off" />
            </label>
            <label className="flex flex-col gap-1 text-sm font-medium">
              <Trans>Trusted CA certificate (PEM)</Trans>
              <Textarea name="ca" required placeholder="-----BEGIN CERTIFICATE-----" spellCheck={false} />
            </label>
            <Button type="submit" disabled={pending}>
              {pending ? <Trans>Connecting…</Trans> : <Trans>Connect computer use</Trans>}
            </Button>
          </form>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </SectionCard>
  )
}
