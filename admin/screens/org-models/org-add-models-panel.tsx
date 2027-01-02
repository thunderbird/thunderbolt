/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { DetailPanel } from '@/components/detail-panel'
import { AddProviderModels } from '@/settings/models/add-provider-models'
import type { OrgModel } from '@shared/org-models'
import { OrgModelPriceFields, OrgModelVisibilitySelect, PriceError } from './org-model-extra-fields'
import { useOrgAddModels } from './use-org-add-models'
import { adminPaths } from '../../admin-paths'
import type { ResourcePageState } from '../../components/use-resource-page-state'

/** Adding models on one of the org's connections, with the member's picker plus visibility and prices. */
export const OrgAddModelsPanel = ({ models, page }: { models: OrgModel[]; page: ResourcePageState }) => {
  const { t } = useLingui()
  const { visibility, setVisibility, priceFields, setPrice, ...picker } = useOrgAddModels({
    models,
    onClose: page.close,
    onDirty: () => page.patch({ dirty: true }),
    onAdded: () => page.select(null),
  })
  return (
    <DetailPanel title={t`Add Model`} onClose={picker.onCancel}>
      <AddProviderModels
        {...picker}
        manageConnectionsTo={adminPaths.connections}
        extra={
          <div className="flex shrink-0 flex-col gap-4">
            <OrgModelVisibilitySelect
              id="add-models-visibility"
              value={visibility}
              onChange={setVisibility}
              disabled={picker.isPending}
            />
            {priceFields.map(({ id, name, fields, isInvalid }) => (
              <OrgModelPriceFields
                key={id}
                idPrefix={`add-price-${id}`}
                legend={name}
                fields={fields}
                error={isInvalid && <PriceError />}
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
