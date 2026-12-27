/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'

/**
 * The HTTP status a failed MCP connect carries: the transport's numeric `code` or `status`
 * (`StreamableHTTPError`, `SseError`), or the `(HTTP 403)` an SSE POST fallback writes into its message.
 */
const httpStatusOf = (error: Error): number | null => {
  const { code, status } = error as { code?: unknown; status?: unknown }
  if (typeof code === 'number') {
    return code
  }
  if (typeof status === 'number') {
    return status
  }
  const match = error.message.match(/\bHTTP (\d{3})\b/)
  return match ? Number(match[1]) : null
}

/**
 * Why an MCP server connection failed, in translated copy, or null when the error doesn't say.
 * The raw transport text stays in the console. An org server with a key goes through the backend
 * proxy (`viaProxy`), which answers 403 when the organization turned the server off, removed it, or
 * took the member's access, and 401 when the session is gone. The proxy also passes the server's own
 * statuses through, so a proxied 401 or 403 may come from the server; the member holds no key there
 * either way. A keyless org server connects directly, so its statuses are the server's.
 */
export const mcpConnectionErrorMessage = (error: Error, viaOrgProxy: boolean): MessageDescriptor | null => {
  const status = httpStatusOf(error)
  if (status === 403) {
    return viaOrgProxy
      ? msg`Your organization turned this server off or removed your access to it.`
      : msg`The server refused the connection.`
  }
  if (status === 401) {
    return viaOrgProxy
      ? msg`The connection wasn't authorized. If this keeps happening, ask your administrator.`
      : msg`The server rejected the credential.`
  }
  if (status === 404) {
    return msg`Nothing answered at this URL. Check the address.`
  }
  if (status !== null && status >= 500) {
    return msg`The server is having trouble. Try again later.`
  }
  return null
}
