/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useState, useTransition, type FormEvent } from 'react'
import { msg } from '@lingui/core/macro'
import { i18n } from '@/i18n'
import { isMacDesktop, isTauriDesktop } from '@/lib/platform'
import {
  connectComputerUse,
  connectInstalledComputerUse,
  disconnectComputerUse,
  useComputerUseStore,
} from './connection'

/** Translate only known native connection errors. Unknown transport text is not displayed. */
export const computerConnectionErrorMessage = (error: unknown): string => {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const httpStatus =
    /^NOCA returned HTTP (\d{3})\. Check controller readiness or refresh the observation before retrying\.$/.exec(
      message,
    )?.[1]
  if (httpStatus) {
    return i18n._(msg`NOCA returned HTTP ${httpStatus}. Check controller readiness and try connecting again.`)
  }
  switch (message) {
    case 'Enter a valid local HTTPS controller URL.':
      return i18n._(msg`Enter a valid local HTTPS controller URL.`)
    case 'NOCA must be an HTTPS loopback origin, such as https://localhost:8000.':
      return i18n._(msg`NOCA must be an HTTPS loopback origin, such as https://localhost:8000.`)
    case 'Enter the NOCA service bearer token without the Bearer prefix.':
      return i18n._(msg`Enter the NOCA service bearer token without the Bearer prefix.`)
    case 'CA certificate is too large.':
      return i18n._(msg`CA certificate is too large.`)
    case "Enter the controller's PEM CA certificate, not its private key.":
      return i18n._(msg`Enter the controller’s PEM CA certificate, not its private key.`)
    case 'Could not configure NOCA TLS trust.':
      return i18n._(msg`Could not configure NOCA TLS trust.`)
    case 'A NOCA request is already running.':
      return i18n._(msg`A NOCA request is already running.`)
    case 'NOCA connection was cancelled.':
      return i18n._(msg`NOCA connection was cancelled.`)
    case 'NOCA is not ready. Check desktop permissions and controller health.':
      return i18n._(msg`NOCA is not ready. Check desktop permissions and controller health.`)
    case 'Could not find the local NOCA installation.':
    case 'Could not read the installed NOCA credentials. Run the setup helper or connect manually.':
      return i18n._(msg`Could not read the installed NOCA credentials. Run the setup helper or connect manually.`)
    case 'The account changed during connection.':
      return i18n._(msg`The account changed during connection.`)
    case 'Computer use is only available on the desktop app.':
      return i18n._(msg`Computer use is only available on the desktop app.`)
    default:
      return i18n._(msg`Could not connect to NOCA. Check the controller URL, token, CA certificate and readiness.`)
  }
}

/** Hold connection form and lifecycle state separately from the settings presentation. */
export const useComputerUseSettingsState = () => {
  const connection = useComputerUseStore((state) => state.connection)
  const [error, setError] = useState('')
  const [pending, startTransition] = useTransition()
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
        setError(computerConnectionErrorMessage(error))
      }
    })
  }
  const connectInstalled = () => {
    setError('')
    startTransition(async () => {
      try {
        await connectInstalledComputerUse()
      } catch (error) {
        setError(computerConnectionErrorMessage(error))
      }
    })
  }
  const disconnect = () => {
    setError('')
    startTransition(async () => {
      try {
        await disconnectComputerUse()
      } catch {
        setError(i18n._(msg`Could not disconnect the controller. Quit Thunderbolt to end the connection.`))
      }
    })
  }
  return {
    connection,
    error,
    pending,
    desktop: isTauriDesktop(),
    macDesktop: isMacDesktop(),
    connect,
    connectInstalled,
    disconnect,
  }
}
