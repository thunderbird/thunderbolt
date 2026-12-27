/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'
import { mcpConnectionErrorMessage } from './mcp-connection-error-copy'

/** The copy a failure resolves to, or null. */
const reasonFor = (error: Error, viaOrgProxy: boolean) => {
  const message = mcpConnectionErrorMessage(error, viaOrgProxy)
  return message && i18n._(message)
}

const transportError = (code: number) =>
  Object.assign(new Error(`Streamable HTTP error: Error POSTing to endpoint: Forbidden`), { code })

describe('mcpConnectionErrorMessage', () => {
  it("says the organization took an org server away on the proxy's 403, and the server refused on any other", () => {
    expect(reasonFor(transportError(403), true)).toBe(
      'Your organization turned this server off or removed your access to it.',
    )
    expect(reasonFor(transportError(403), false)).toBe('The server refused the connection.')
  })

  it('never names a credential on a proxied 401, where the member holds none', () => {
    expect(reasonFor(transportError(401), true)).toBe(
      "The connection wasn't authorized. If this keeps happening, ask your administrator.",
    )
  })

  it('reads the status from a numeric status property', () => {
    expect(reasonFor(Object.assign(new Error('SSE error'), { status: 404 }), false)).toBe(
      'Nothing answered at this URL. Check the address.',
    )
  })

  it('has no reason for a status it does not map', () => {
    expect(reasonFor(transportError(429), false)).toBeNull()
  })

  it('reads the status from an SSE fallback message', () => {
    expect(reasonFor(new Error('Error POSTing to endpoint (HTTP 403): Forbidden'), true)).toBe(
      'Your organization turned this server off or removed your access to it.',
    )
  })

  it('names a refused credential, a missing endpoint and a failing server', () => {
    expect(reasonFor(transportError(401), false)).toBe('The server rejected the credential.')
    expect(reasonFor(transportError(404), false)).toBe('Nothing answered at this URL. Check the address.')
    expect(reasonFor(transportError(502), true)).toBe('The server is having trouble. Try again later.')
  })

  it('has no reason for an error without a status', () => {
    expect(reasonFor(new TypeError('Failed to fetch'), false)).toBeNull()
  })
})
