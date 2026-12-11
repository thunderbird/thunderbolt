/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { googleMcpServiceNames, type GoogleMcpServiceName } from '@shared/google-mcp-services'
import { googleMcpUrl } from './endpoints'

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
  /**
   * The product's documented scopes, from its MCP reference (for example
   * https://developers.google.com/workspace/gmail/api/reference/mcp). The servers advertise far
   * more, including full `https://mail.google.com/` access, which no tool needs.
   */
  scopes: readonly string[]
}

/** Expands a Google scope name into its full scope URL. */
const googleScope = (name: string) => `https://www.googleapis.com/auth/${name}`

const defineService = (name: GoogleMcpServiceName, title: string, scopes: readonly string[]): GoogleMcpService => ({
  name,
  serverId: `google-${name}`,
  title,
  url: googleMcpUrl(name),
  scopes: scopes.map(googleScope),
})

const driveScopes = ['drive.readonly', 'drive.file']

/** Every Google Workspace product the app knows how to connect, by `GOOGLE_MCP_SERVICES` name. */
export const googleMcpServices: Readonly<Record<GoogleMcpServiceName, GoogleMcpService>> = {
  gmail: defineService('gmail', 'Gmail', ['gmail.modify', 'gmail.compose', 'gmail.settings.basic']),
  calendar: defineService('calendar', 'Google Calendar', [
    'calendar.calendarlist.readonly',
    'calendar.events.freebusy',
    'calendar.events',
  ]),
  drive: defineService('drive', 'Google Drive', driveScopes),
  docs: defineService('docs', 'Google Docs', [...driveScopes, 'documents']),
  sheets: defineService('sheets', 'Google Sheets', [...driveScopes, 'spreadsheets']),
}

const isGoogleMcpServiceName = (name: string): name is GoogleMcpServiceName =>
  (googleMcpServiceNames as readonly string[]).includes(name)

/** Resolves the names a deployment enabled to the products this build knows, ignoring any it does not. */
export const resolveGoogleMcpServices = (names: readonly string[]): GoogleMcpService[] =>
  names.filter(isGoogleMcpServiceName).map((name) => googleMcpServices[name])

/** Every MCP server row id the Google connection can own. */
export const googleMcpServerIds: readonly string[] = Object.values(googleMcpServices).map((service) => service.serverId)

/** The product an MCP endpoint belongs to, if it is one of Google's. */
export const findGoogleMcpServiceByUrl = (serverUrl: string): GoogleMcpService | undefined => {
  const url = serverUrl.replace(/\/+$/, '')
  return Object.values(googleMcpServices).find((service) => service.url === url)
}

/** The product whose MCP server row has this id, if it is one of Google's. */
export const findGoogleMcpService = (serverId: string): GoogleMcpService | undefined =>
  Object.values(googleMcpServices).find((service) => service.serverId === serverId)

/** True for the MCP server rows the Google connection owns, which Settings shows as one Google entry. */
export const isGoogleMcpServerId = (id: string): boolean => findGoogleMcpService(id) !== undefined

/** The OAuth scopes the given products need, each listed once. */
export const googleProductScopes = (services: readonly GoogleMcpService[]): string[] => [
  ...new Set(services.flatMap((service) => service.scopes)),
]
