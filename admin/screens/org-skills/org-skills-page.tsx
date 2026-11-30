/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { BookOpen } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { AdminPage } from '../../components/admin-page'

/** The skills the built-in agent loads for every member. */
export const OrgSkillsPage = () => {
  const { t } = useLingui()
  return (
    <AdminPage title={t`Skills`} isEmpty>
      <EmptyState icon={BookOpen} title={t`Skills are coming soon`} />
    </AdminPage>
  )
}
