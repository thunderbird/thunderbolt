/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Embedded surfaces: the host half of the Embedded Surface Protocol and the error display shared by HTML frames.
 *
 * `createSurfaceConnection` is the RPC core every surface (artifacts today, browser pages next) talks to its
 * guest through; each surface supplies its own `SurfaceTransport`, which authenticates the peer.
 */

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
