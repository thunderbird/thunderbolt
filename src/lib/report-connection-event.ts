/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useHttpClient } from '@/contexts/http-client-context'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import type { HttpClient } from '@/lib/http'
import type { connectionEventActions, connectionEventTargetTypes } from '@shared/admin-api'

/** A change to one of the user's own connections that the server can't see: it happens on the device. */
export type ConnectionEvent = {
  action: (typeof connectionEventActions)[number]
  target: { type: (typeof connectionEventTargetTypes)[number]; id: string }
  provider?: string
  authMethod?: 'oauth' | 'api_key' | 'none'
  /** How many targets one event covers, when it reports several at once; `target` is the first. */
  count?: number
}

/**
 * Report a connection change to the organization's audit log, where it is labelled
 * client-reported. Best effort: the change is already made on the device, so a report that fails
 * (offline, say) is dropped with a warning, never retried or surfaced. Never put a URL, name or
 * credential in it; the backend accepts ids and enums only.
 */
export const reportConnectionEvent = (httpClient: HttpClient, event: ConnectionEvent) => {
  void (async () => {
    try {
      await httpClient.post('audit/client-events', { json: event })
    } catch (error) {
      console.warn('Could not report a connection change to the audit log', error)
    }
  })()
}

/** `reportConnectionEvent` bound to the app's authenticated client; without a server session there is no audit log to report to. */
export const useReportConnectionEvent = () => {
  const httpClient = useHttpClient()
  const isAuthenticated = useServerAuthentication()
  return (event: ConnectionEvent) => {
    if (isAuthenticated) {
      reportConnectionEvent(httpClient, event)
    }
  }
}
