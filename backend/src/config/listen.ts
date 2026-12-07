/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** The interface a server binds: `HOST`, else every interface in production, else loopback. */
export const listenHostname = () =>
  process.env.HOST ? process.env.HOST : process.env.NODE_ENV === 'production' ? '0.0.0.0' : 'localhost'

/**
 * Must stay strictly above the ALB idle timeout (60s) — see deploy/pulumi; Bun cap is 255.
 * If the server closes first, the ALB reuses a dead connection and returns 502.
 */
export const serverIdleTimeoutSecs = 120
