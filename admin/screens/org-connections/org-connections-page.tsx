/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Plug } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { AdminPage } from '../../components/admin-page'

/** The org's provider connections and MCP servers. */
export const OrgConnectionsPage = () => {
  const { t } = useLingui()
  return (
    <AdminPage title={t`Connections`} isEmpty>
      <EmptyState icon={Plug} title={t`Connections are coming soon`} />
    </AdminPage>
  )
}
