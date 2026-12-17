/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Wire vocabulary shared by every embedded surface (HTML artifacts, browser pages): JSON-RPC 2.0
 * messages over a document-owned MessageChannel port. Each surface defines its own request methods;
 * the error codes and the `esp/*` notification names below are common to all of them.
 */

/** Standard JSON-RPC 2.0 error codes. */
export const jsonRpcErrorCodes = {
  /** Invalid JSON. Structured clone cannot produce it; reserved for completeness. */
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const

export type JsonRpcError = { code: number; message: string }

/** Wire method names for guest-to-host notifications (no `id`, no reply). */
export const espNotifications = {
  ready: 'esp/ready',
  disconnect: 'esp/disconnect',
  height: 'esp/height',
  error: 'esp/error',
} as const
