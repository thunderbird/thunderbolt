/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { GoogleMcpServiceName } from '@shared/google-mcp-services'
import { googleIssuer, googleMcpServiceOf } from '@/integrations/google-mcp/endpoints'

/** Backend relays that hold a confidential client's secret (`/v1/auth/<provider>/*`). */
export type OAuthRelayProvider = 'google'

/**
 * An authorization server that offers neither Dynamic Client Registration nor CIMD, so MCP
 * servers behind it can only be authorized with a client the deployment registered by hand.
 * The client secret never reaches the device: the client ID comes from the backend relay's
 * `/config`, and the code exchange and refresh go through the same relay.
 */
export type PreregisteredClient = {
  relayProvider: OAuthRelayProvider
  /** Added to the authorization URL, after the SDK has built it. */
  extraAuthorizationParams: Readonly<Record<string, string>>
  /**
   * Scopes to request for an MCP server URL, or `undefined` to fall back to the resource's
   * advertised `scopes_supported`.
   */
  scopeFor: (serverUrl: string) => string | undefined
}

const googleScope = (name: string) => `https://www.googleapis.com/auth/${name}`

/**
 * Scopes per Google Workspace MCP product, as Google documents them for each product's tools.
 * The servers advertise far more (Gmail lists 20, including full `https://mail.google.com/`
 * access), and requesting the advertised set verbatim would ask users for restricted access
 * no tool needs.
 */
const googleScopesByProduct: Readonly<Record<GoogleMcpServiceName, readonly string[]>> = {
  gmail: ['gmail.modify', 'gmail.compose', 'gmail.settings.basic'].map(googleScope),
  calendar: ['calendar.calendarlist.readonly', 'calendar.events.freebusy', 'calendar.events'].map(googleScope),
  drive: ['drive.readonly', 'drive.file'].map(googleScope),
  docs: ['drive.readonly', 'drive.file', 'documents'].map(googleScope),
  sheets: ['drive.readonly', 'drive.file', 'spreadsheets'].map(googleScope),
}

const google: PreregisteredClient = {
  relayProvider: 'google',
  // Google issues a refresh token only for offline access granted on a consent screen, so
  // without these a reconnect yields a token that cannot be refreshed after an hour.
  extraAuthorizationParams: { access_type: 'offline', prompt: 'consent' },
  scopeFor: (serverUrl) => {
    const product = googleMcpServiceOf(serverUrl)
    return product && googleScopesByProduct[product].join(' ')
  },
}

/**
 * Issuer identifiers compared with a trailing slash ignored. Google's protected-resource
 * metadata names `https://accounts.google.com/` while its AS metadata declares the issuer
 * `https://accounts.google.com`; both identify the same server.
 */
export const isSameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

const preregisteredClients: ReadonlyArray<{ issuer: string; client: PreregisteredClient }> = [
  { issuer: googleIssuer, client: google },
]

/** Returns the pre-registered client for an authorization server issuer, if the app has one. */
export const findPreregisteredClient = (issuer: string): PreregisteredClient | undefined =>
  preregisteredClients.find((entry) => isSameIssuer(entry.issuer, issuer))?.client
