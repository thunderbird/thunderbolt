/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Embedded surfaces: the request correlation, host connection and error display shared by HTML frames.
 *
 * New code uses `createSurfaceConnection`, the Embedded Surface Protocol's host connection, which also serves
 * desktop browser pages. `createPendingRequests` is the older correlation registry for the HTML frame bridge.
 */

export { createPendingRequests, type PendingRequests } from './pending-requests'
export {
  createSurfaceConnection,
  defineSurfaceNotification,
  defineSurfaceRequest,
  SurfaceRpcError,
  type SurfaceConnection,
  type SurfaceConnectionOptions,
  type SurfaceHandlerContext,
  type SurfaceHandshakeOutcome,
  type SurfaceNotificationHandler,
  type SurfaceRequestHandler,
  type SurfaceRequestOptions,
  type SurfaceRequestOutcome,
  type SurfaceTransport,
  type SurfaceTransportListener,
} from './surface-connection'
export { EmbeddedErrorStrip } from './surface-status'
