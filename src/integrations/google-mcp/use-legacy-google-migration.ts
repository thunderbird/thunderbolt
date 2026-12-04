/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useDatabase } from '@/contexts'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { migrateLegacyGoogleConnection } from './migrate-legacy'

/**
 * Carries an old Google integration connection over to the built-in Google MCP servers once
 * the backend session exists (the relay needs it). A failure leaves the old row for the next launch.
 */
export const useLegacyGoogleMigration = (): void => {
  const db = useDatabase()
  const queryClient = useQueryClient()
  const authenticated = useServerAuthentication()

  useEffect(() => {
    if (!authenticated) {
      return
    }
    const migrate = async () => {
      try {
        if (await migrateLegacyGoogleConnection(db)) {
          await queryClient.invalidateQueries({ queryKey: ['integrationStatus'] })
        }
      } catch (error) {
        console.warn('Deferred moving the Google connection to its MCP servers:', error)
      }
    }
    void migrate()
  }, [authenticated, db, queryClient])
}
