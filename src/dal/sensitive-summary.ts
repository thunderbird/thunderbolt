/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '@/lib/utils'
import { urlOrigin } from './export-rows'
import { credentialTableNames } from './table-specs'

/** What a backup changes about how the app connects to services, counted from its rows. */
export type SensitiveSummary = {
  mcpServers: { count: number; origins: string[] }
  providerConnections: number
  /** `models` rows with a URL of their own. */
  modelsWithOwnUrl: { count: number; origins: string[] }
  agents: number
  /** Rows of every credential table: saved keys and tokens. */
  secrets: number
}

/**
 * Collects a {@link SensitiveSummary} table by table, so a streaming reader can feed it part by part and the JSON
 * path whole tables. Rows that aren't records are ignored; validation happens elsewhere. Origins are de-duplicated,
 * and a URL that doesn't parse adds none.
 */
export const createSensitiveSummary = () => {
  const counts = { mcpServers: 0, providerConnections: 0, modelsWithOwnUrl: 0, agents: 0, secrets: 0 }
  const mcpOrigins = new Set<string>()
  const modelOrigins = new Set<string>()
  const addOrigins = (origins: Set<string>, rows: Record<string, unknown>[]) =>
    rows.forEach(({ url }) => {
      const origin = typeof url === 'string' ? urlOrigin(url) : ''
      if (origin) {
        origins.add(origin)
      }
    })

  const add = (table: string, rows: readonly unknown[]) => {
    const records = rows.filter(isRecord)
    if (table === 'mcp_servers') {
      counts.mcpServers += records.length
      addOrigins(mcpOrigins, records)
    } else if (table === 'models') {
      const withUrl = records.filter(({ url }) => url !== null && url !== undefined)
      counts.modelsWithOwnUrl += withUrl.length
      addOrigins(modelOrigins, withUrl)
    } else if (table === 'provider_connections') {
      counts.providerConnections += records.length
    } else if (table === 'agents') {
      counts.agents += records.length
    } else if (credentialTableNames.has(table)) {
      counts.secrets += records.length
    }
  }

  const result = (): SensitiveSummary => ({
    mcpServers: { count: counts.mcpServers, origins: [...mcpOrigins] },
    providerConnections: counts.providerConnections,
    modelsWithOwnUrl: { count: counts.modelsWithOwnUrl, origins: [...modelOrigins] },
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
