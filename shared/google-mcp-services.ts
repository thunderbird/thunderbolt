/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Google Workspace MCP products the app can connect as built-in servers. A deployment lists
 * the ones whose MCP API it enabled in its Cloud project (`GOOGLE_MCP_SERVICES`): the app
 * cannot read that from Google, and a product whose API is off fails every call with a 403.
 */
export const googleMcpServiceNames = ['gmail', 'calendar', 'drive', 'docs', 'sheets'] as const

export type GoogleMcpServiceName = (typeof googleMcpServiceNames)[number]

/** What a deployment gets when it sets no `GOOGLE_MCP_SERVICES`: the mail and calendar the old integration covered. */
export const defaultGoogleMcpServices: readonly GoogleMcpServiceName[] = ['gmail', 'calendar']

/**
 * Splits a comma-separated `GOOGLE_MCP_SERVICES` value into trimmed, lower-cased names, each
 * once. Unset means the default; an empty string means none. Names are validated by the caller.
 */
export const parseGoogleMcpServices = (raw: string | undefined): string[] =>
  raw === undefined
    ? [...defaultGoogleMcpServices]
    : [
        ...new Set(
          raw
            .split(',')
            .map((name) => name.trim().toLowerCase())
            .filter(Boolean),
        ),
      ]
