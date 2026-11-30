/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Cpu } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { AdminPage } from '../../components/admin-page'

/** The org's models, and the switches for the catalog models. */
export const OrgModelsPage = () => {
  const { t } = useLingui()
  return (
    <AdminPage title={t`Models`} isEmpty>
      <EmptyState icon={Cpu} title={t`Models are coming soon`} />
    </AdminPage>
  )
}
