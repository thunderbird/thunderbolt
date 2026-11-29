/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '@/lib/utils'
import { urlOrigin } from './export-rows'
import { credentialTableNames } from './table-specs'

/** Servers or models with an address, by origin. */
export type OriginSummary = {
  count: number
  /** Distinct origins the file lists. */
  origins: string[]
}

/** What a backup changes about how the app connects to services, counted from its rows. */
export type SensitiveSummary = {
  mcpServers: OriginSummary
  providerConnections: number
  /** `models` rows with a URL of their own. */
  modelsWithOwnUrl: OriginSummary
  agents: number
  /** Rows of every credential table: saved keys and tokens. */
  secrets: number
}

/** Collects distinct origins as rows stream past. */
const createOriginSummary = () => {
  const state = { count: 0, origins: new Set<string>() }
  return {
    add: (rows: Record<string, unknown>[]) =>
      rows.forEach(({ url }) => {
        state.count += 1
        const origin = typeof url === 'string' ? urlOrigin(url) : ''
        if (origin) {
          state.origins.add(origin)
        }
      }),
    result: (): OriginSummary => ({ count: state.count, origins: [...state.origins] }),
  }
}

/**
 * Collects a {@link SensitiveSummary} table by table, so a streaming reader can feed it part by part and the JSON
 * path whole tables. Rows that aren't records are ignored; validation happens elsewhere. A URL that doesn't parse adds
 * no origin.
 */
export const createSensitiveSummary = () => {
  const counts = { providerConnections: 0, agents: 0, secrets: 0 }
  const mcpServers = createOriginSummary()
  const modelsWithOwnUrl = createOriginSummary()

  const add = (table: string, rows: readonly unknown[]) => {
    const records = rows.filter(isRecord)
    if (table === 'mcp_servers') {
      mcpServers.add(records)
    } else if (table === 'models') {
      modelsWithOwnUrl.add(records.filter(({ url }) => url !== null && url !== undefined))
    } else if (table === 'provider_connections') {
      counts.providerConnections += records.length
    } else if (table === 'agents') {
      counts.agents += records.length
    } else if (credentialTableNames.has(table)) {
      counts.secrets += records.length
    }
  }

  const result = (): SensitiveSummary => ({
    mcpServers: mcpServers.result(),
    providerConnections: counts.providerConnections,
    modelsWithOwnUrl: modelsWithOwnUrl.result(),
    agents: counts.agents,
    secrets: counts.secrets,
  })

  return { add, result }
}

/** Whether the summary has anything to tell the user. */
export const hasSensitiveRows = (summary: SensitiveSummary): boolean =>
  summary.mcpServers.count +
    summary.providerConnections +
    summary.modelsWithOwnUrl.count +
    summary.agents +
    summary.secrets >
  0
