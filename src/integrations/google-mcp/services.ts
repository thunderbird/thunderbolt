/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { googleMcpServiceNames, type GoogleMcpServiceName } from '@shared/google-mcp-services'
import { findPreregisteredClient } from '@/lib/mcp-auth/preregistered-clients'
import { googleIssuer, googleMcpUrl } from './endpoints'

/**
 * Id of the Google connection as a whole: the one consent and its handshake. Each product is
 * then its own MCP server row under {@link GoogleMcpService.serverId}.
 */
export const googleConnectionId = 'google'

export type GoogleMcpService = {
  name: GoogleMcpServiceName
  /** Fixed `mcp_servers` id, so a reconnect revives the same row instead of adding another. */
  serverId: string
  /** Also the tool prefix the model sees (`gmail_search_threads`, `google_calendar_list_events`). */
  title: string
  url: string
}

const service = (name: GoogleMcpServiceName, title: string): GoogleMcpService => ({
  name,
  serverId: `google-${name}`,
  title,
  url: googleMcpUrl(name),
})

/** Every Google Workspace product the app knows how to connect, by `GOOGLE_MCP_SERVICES` name. */
export const googleMcpServices: Readonly<Record<GoogleMcpServiceName, GoogleMcpService>> = {
  gmail: service('gmail', 'Gmail'),
  calendar: service('calendar', 'Google Calendar'),
  drive: service('drive', 'Google Drive'),
  docs: service('docs', 'Google Docs'),
  sheets: service('sheets', 'Google Sheets'),
}

const isGoogleMcpServiceName = (name: string): name is GoogleMcpServiceName =>
  (googleMcpServiceNames as readonly string[]).includes(name)

/** Resolves the names a deployment enabled to the products this build knows, ignoring any it does not. */
export const resolveGoogleMcpServices = (names: readonly string[]): GoogleMcpService[] =>
  names.filter(isGoogleMcpServiceName).map((name) => googleMcpServices[name])

/** Every MCP server row id the Google connection can own. */
export const googleMcpServerIds: readonly string[] = Object.values(googleMcpServices).map((service) => service.serverId)

/** The product whose MCP server row has this id, if it is one of Google's. */
export const findGoogleMcpService = (serverId: string): GoogleMcpService | undefined =>
  Object.values(googleMcpServices).find((service) => service.serverId === serverId)

/** True for the MCP server rows the Google connection owns, which Settings shows as one Google entry. */
export const isGoogleMcpServerId = (id: string): boolean => findGoogleMcpService(id) !== undefined

/** The OAuth scopes the given products need, each listed once. */
export const googleProductScopes = (services: readonly GoogleMcpService[]): string[] => {
  const google = findPreregisteredClient(googleIssuer)
  return [...new Set(services.flatMap((service) => google?.scopeFor(service.url)?.split(' ') ?? []))]
}
