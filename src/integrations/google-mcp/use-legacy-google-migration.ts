/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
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
 * Whether the legacy migration can read the relay: a selected server's relay needs that
 * server's session; standalone, the public relay needs none.
 */
export const canReachGoogleRelay = ({ hasServer, isAuthenticated }: { hasServer: boolean; isAuthenticated: boolean }) =>
  isAuthenticated || !hasServer

/**
 * Carries an old Google integration connection over to the built-in Google MCP servers. With a
 * server selected it waits for that server's session (its relay needs one); standalone, the
 * public relay needs none, so it runs at once.
 *
 * Temporary, like {@link migrateLegacyGoogleConnection}.
 */
export const useLegacyGoogleMigration = (): void => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const isAuthenticated = useServerAuthentication()
  const hasServer = useLocalSettingsStore((state) => Boolean(state.cloudUrl))
  const canReachRelay = canReachGoogleRelay({ hasServer, isAuthenticated })

  useEffect(() => {
    if (!canReachRelay) {
      return
    }
    return runLegacyGoogleMigration({
      db,
      onMigrated: () => queryClient.invalidateQueries({ queryKey: ['integrationStatus'] }),
    })
  }, [canReachRelay, db, queryClient])
}
