/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { QueryableDatabase } from '@/db/client'
import { createDeploymentConnectionReader, hasDeploymentConnection } from '@/org/deployment-connections'
import { fetchPublicWithTrailers, type TinfoilFetch } from './trailer-fetch'
import { tinfoilUpstreamOriginStore, type TinfoilUpstreamOriginStore } from './upstream-origin'

const defaultIntervalMs = 60_000
const defaultTimeoutMs = 5_000

export type TinfoilKeepWarmLogger = {
  debug: (context: Record<string, unknown>, message: string) => void
  warn: (context: Record<string, unknown>, message: string) => void
}

type TinfoilKeepWarmOptions = {
  /** Defaults to the proxy's own transport, whose connection pool this keeps warm. */
  fetchFn?: TinfoilFetch
  intervalMs?: number
  timeoutMs?: number
  logger: TinfoilKeepWarmLogger
  upstreamOriginStore?: Pick<TinfoilUpstreamOriginStore, 'get'>
}

type TinfoilKeepWarmController = {
  start: () => Promise<void>
  stop: () => void
}

/**
 * Create a lifecycle controller that keeps the Tinfoil proxy's connection pool warm. It runs only when the
 * deployment has a Tinfoil connection at boot, on or off, and each tick reads that connection, skipping while it
 * is off or has no key.
 */
export const createTinfoilKeepWarm = (
  database: Pick<QueryableDatabase, 'select'>,
  options: TinfoilKeepWarmOptions,
): TinfoilKeepWarmController => {
  const fetchFn = options.fetchFn ?? fetchPublicWithTrailers
  const intervalMs = options.intervalMs ?? defaultIntervalMs
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
  const upstreamOriginStore = options.upstreamOriginStore ?? tinfoilUpstreamOriginStore
  const deploymentConnections = createDeploymentConnectionReader(database)
  const state: { intervalId?: ReturnType<typeof setInterval> } = {}

  const keepWarm = async () => {
    try {
      const connection = await deploymentConnections('tinfoil')
      if (!connection) {
        return
      }
      const defaultEnclaveUrl = connection.url.replace(/\/+$/, '')
      const apiPathPrefix = new URL(defaultEnclaveUrl).pathname.replace(/\/$/, '')
      const latestOrigin = upstreamOriginStore.get(defaultEnclaveUrl)
      const modelsUrl = `${latestOrigin ? `${latestOrigin}${apiPathPrefix}` : defaultEnclaveUrl}/models`
      const response = await fetchFn(modelsUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${connection.key}` },
        signal: AbortSignal.timeout(timeoutMs),
      })
      await response.arrayBuffer()

      if (!response.ok) {
        options.logger.debug(
          { status: response.status },
          'Tinfoil enclave keep-warm request returned a non-success status',
        )
      }
    } catch (error) {
      // Background probe failures must never affect server availability.
      options.logger.debug(
        { errorName: error instanceof Error ? error.name : 'UnknownError' },
        'Tinfoil enclave keep-warm request failed',
      )
    }
  }

  /**
   * Whether the deployment has a Tinfoil connection. The read runs once per start, so a failure is a warning: it
   * leaves keep-warm off for this worker, and must never affect server availability.
   */
  const hasTinfoilConnection = async () => {
    try {
      return await hasDeploymentConnection(database, 'tinfoil')
    } catch (error) {
      options.logger.warn(
        { errorName: error instanceof Error ? error.name : 'UnknownError' },
        'Tinfoil enclave keep-warm could not read its connection, so it stays off',
      )
      return false
    }
  }

  const start = async () => {
    if (state.intervalId) {
      return
    }
    // Admins can only add back a removed Tinfoil connection, which still counts here, so a deployment with no row at boot never needs the timer.
    const configured = await hasTinfoilConnection()
    // A second start may have set the timer while this one read.
    if (!configured || state.intervalId) {
      return
    }

    void keepWarm()
    state.intervalId = setInterval(() => void keepWarm(), intervalMs)
  }

  const stop = () => {
    clearInterval(state.intervalId)
    state.intervalId = undefined
  }

  return { start, stop }
}
