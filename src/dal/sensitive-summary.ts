/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isRecord } from '@/lib/utils'
import { urlOrigin } from './export-rows'
import { credentialTableNames } from './table-specs'

/** Servers or models with an address, by origin: the first few to show, and how many rows the list leaves out. */
export type OriginSummary = {
  count: number
  /** Distinct origins, the first {@link shownOriginCount} the file lists. */
  origins: string[]
  /** Rows with an origin not in `origins`, so the dialog can say "and N others". */
  otherCount: number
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

/** How many origins the dialog names; the rest are counted. */
export const shownOriginCount = 5

/**
 * Longest origin the dialog names: `https://`, a 253-character DNS name and a port. The app saves any URL the parser
 * accepts, so a longer one is counted among the others rather than refused, and is never held.
 */
export const maxShownOriginLength = 300

/**
 * Collects origins as rows stream past, holding only the few it shows, so a backup listing many servers, or servers
 * with huge hostnames, can't grow what the check holds.
 */
const createOriginSummary = () => {
  const state = { count: 0, origins: [] as string[], otherCount: 0 }
  return {
    add: (rows: Record<string, unknown>[]) =>
      rows.forEach(({ url }) => {
        state.count += 1
        const origin = typeof url === 'string' ? urlOrigin(url) : ''
        if (!origin || state.origins.includes(origin)) {
          return
        }
        if (state.origins.length < shownOriginCount && origin.length <= maxShownOriginLength) {
          state.origins.push(origin)
          return
        }
        state.otherCount += 1
      }),
    result: (): OriginSummary => ({ ...state, origins: [...state.origins] }),
  }
}

/**
 * Collects a {@link SensitiveSummary} table by table, so a streaming reader can feed it part by part and the JSON
 * path whole tables. Rows that aren't records are ignored; validation happens elsewhere. A URL that doesn't parse adds
 * no origin. Its memory is fixed, whatever the backup holds.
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
