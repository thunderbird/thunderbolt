/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { GoogleMcpServiceName } from '@shared/google-mcp-services'
import { loopbackOrigin } from '@shared/url'

/**
 * One loopback origin standing in for every Google host: the QA stack's fake Google
 * (`.github/qa/scripts/fake-google.ts`). Honoured only on a loopback host, so a real build
 * always talks to Google.
 */
const fakeGoogleOrigin = loopbackOrigin(import.meta.env.VITE_GOOGLE_BASE_URL)

/** The authorization server behind every Google Workspace MCP server. */
export const googleIssuer = fakeGoogleOrigin ?? 'https://accounts.google.com'

/** Google's token endpoint. Refresh goes through the backend relay; this is recorded with the credential. */
export const googleTokenEndpoint = fakeGoogleOrigin
  ? `${fakeGoogleOrigin}/token`
  : 'https://oauth2.googleapis.com/token'

/** Origin of Google's REST APIs, which the connection uses only for the account's profile. */
export const googleApisUrl = fakeGoogleOrigin ?? 'https://www.googleapis.com'

/**
 * A product's MCP endpoint: its own host at Google, a path of its own on the fake. The fake
 * serves the same `/<product>mcp/mcp/v1` paths (`.github/qa/scripts/fake-google.ts`).
 */
export const googleMcpUrl = (name: GoogleMcpServiceName): string =>
  fakeGoogleOrigin ? `${fakeGoogleOrigin}/${name}mcp/mcp/v1` : `https://${name}mcp.googleapis.com/mcp/v1`
