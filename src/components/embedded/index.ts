/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Embedded surfaces: the request correlation and error display shared by HTML frames.
 *
 * `createPendingRequests` correlates requests and replies for the HTML frame bridge.
 */

export { createPendingRequests, type PendingRequests } from './pending-requests'
export { EmbeddedErrorStrip } from './surface-status'
