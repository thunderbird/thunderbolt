/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export type TinfoilUpstreamOriginStore = {
  /** The latest origin, only if it was recorded for this connection URL. */
  get: (connectionUrl: string) => string | null
  record: (upstreamUrl: string, connectionUrl: string) => void
}

/** Create a store that retains only the latest Tinfoil upstream origin, with the connection URL it served. */
export const createTinfoilUpstreamOriginStore = (): TinfoilUpstreamOriginStore => {
  const state: { latestOrigin: string | null; connectionUrl: string | null } = {
    latestOrigin: null,
    connectionUrl: null,
  }

  return {
    get: (connectionUrl) => (state.connectionUrl === connectionUrl ? state.latestOrigin : null),
    record: (upstreamUrl, connectionUrl) => {
      state.latestOrigin = new URL(upstreamUrl).origin
      state.connectionUrl = connectionUrl
    },
  }
}

export const tinfoilUpstreamOriginStore = createTinfoilUpstreamOriginStore()
