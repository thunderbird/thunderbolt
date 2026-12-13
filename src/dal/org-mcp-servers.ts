/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQuery } from '@powersync/tanstack-react-query'
import { asc } from 'drizzle-orm'
import { useDatabase } from '@/contexts'
import type { AnyDrizzleDatabase } from '../db/database-interface'
import { orgMcpServersTable } from '../db/tables'

/** The org's MCP servers the member may use, by name, as the last `GET /v1/org/resources` stored them. */
export const getOrgMcpServers = (db: AnyDrizzleDatabase) =>
  db.select().from(orgMcpServersTable).orderBy(asc(orgMcpServersTable.name), asc(orgMcpServersTable.id))

/** The live query of {@link getOrgMcpServers}: one cache entry for every caller. */
export const useOrgMcpServerRows = () => {
  const db = useDatabase()
  return useQuery({ queryKey: ['org-mcp-servers'], query: toCompilableQuery(getOrgMcpServers(db)) })
}
