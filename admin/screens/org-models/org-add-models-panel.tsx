/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { AddProviderModels } from '@/settings/models/add-provider-models'
import { orgProviderTypes, type OrgProviderType } from '@shared/org-connections'
import type { OrgModel } from '@shared/org-models'
import { getOrgProviderDefinition } from '../org-connections/org-provider-definitions'
import { useOrgAddModels } from './use-org-add-models'

const isOrgProvider = (provider: string): provider is OrgProviderType =>
  (orgProviderTypes as readonly string[]).includes(provider)

/** Adding models on one of the org's connections, with the member's picker. */
export const OrgAddModelsPanel = ({ models, onClose }: { models: OrgModel[]; onClose: () => void }) => {
  const { t } = useLingui()
  const state = useOrgAddModels({ models, onClose })
  return (
    <DetailPanel title={t`Add Model`} onClose={state.onCancel} bodyLayout="fill">
      <AddProviderModels
        {...state}
        manageConnectionsTo="/admin/thunderbolt/connections"
        getProviderName={(provider) => (isOrgProvider(provider) ? getOrgProviderDefinition(provider).name : provider)}
      />
    </DetailPanel>
  )
}
