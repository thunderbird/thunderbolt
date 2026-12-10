/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { AddProviderModels } from '@/settings/models/add-provider-models'
import { orgProviderTypes, type OrgProviderType } from '@shared/org-connections'
import type { OrgModel } from '@shared/org-models'
import { getOrgProviderDefinition } from '../org-connections/org-provider-definitions'
import { OrgModelPriceFields, OrgModelVisibilitySelect } from './org-model-extra-fields'
import { useOrgAddModels } from './use-org-add-models'

const isOrgProvider = (provider: string): provider is OrgProviderType =>
  (orgProviderTypes as readonly string[]).includes(provider)

/** Adding models on one of the org's connections, with the member's picker plus visibility and prices. */
export const OrgAddModelsPanel = ({ models, onClose }: { models: OrgModel[]; onClose: () => void }) => {
  const { t } = useLingui()
  const { visibility, setVisibility, priceFields, setPrice, ...picker } = useOrgAddModels({ models, onClose })
  return (
    <DetailPanel title={t`Add Model`} onClose={picker.onCancel}>
      <AddProviderModels
        {...picker}
        manageConnectionsTo="/admin/thunderbolt/connections"
        getProviderName={(provider) => (isOrgProvider(provider) ? getOrgProviderDefinition(provider).name : provider)}
        extra={
          <div className="flex shrink-0 flex-col gap-4">
            <OrgModelVisibilitySelect
              id="add-models-visibility"
              value={visibility}
              onChange={setVisibility}
              disabled={picker.isPending}
            />
            {priceFields.map(({ id, name, fields }) => (
              <OrgModelPriceFields
                key={id}
                idPrefix={`add-price-${id}`}
                legend={name}
                fields={fields}
                onChange={(field, value) => setPrice(id, field, value)}
                disabled={picker.isPending}
              />
            ))}
          </div>
        }
      />
    </DetailPanel>
  )
}
