/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Bot } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { AdminPage } from '../../components/admin-page'

/** The agents members may use: the ones the deployment ships, and the ACP agents the org registers for its groups. */
export const AgentsPage = () => {
  const { t } = useLingui()
  return (
    <AdminPage title={t`Agents`} isEmpty>
      <EmptyState icon={Bot} title={t`Agents are coming soon`} />
    </AdminPage>
  )
}
