/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import { createIdentityController } from '@/lib/identity-lifetime'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { migrateLegacyGoogleConnection } from './migrate-legacy'

type LegacyMigrationRun = {
  db: AnyDrizzleDatabase
  onMigrated: () => Promise<unknown>
  migrate?: typeof migrateLegacyGoogleConnection
}

/**
 * Runs the legacy Google migration bound to the current identity and returns its cancel. A
 * failure is logged and leaves the old row for the next launch; a sign-out or cancel abandons
 * the run without saving or logging.
 */
export const runLegacyGoogleMigration = ({
  db,
  onMigrated,
  migrate = migrateLegacyGoogleConnection,
}: LegacyMigrationRun): (() => void) => {
  const controller = createIdentityController()
  const run = async () => {
    try {
      if (await migrate(db, { signal: controller.signal })) {
        await onMigrated()
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.warn('Deferred moving the Google connection to its MCP servers:', error)
      }
    }
  }
  void run()
  return () => controller.abort()
}

/**
 * Carries an old Google integration connection over to the built-in Google MCP servers once
 * the backend session exists (the relay needs it).
 *
 * Temporary, like {@link migrateLegacyGoogleConnection}.
 */
export const useLegacyGoogleMigration = (): void => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const isAuthenticated = useServerAuthentication()

  useEffect(() => {
    if (!isAuthenticated) {
      return
    }
    return runLegacyGoogleMigration({
      db,
      onMigrated: () => queryClient.invalidateQueries({ queryKey: ['integrationStatus'] }),
    })
  }, [isAuthenticated, db, queryClient])
}
