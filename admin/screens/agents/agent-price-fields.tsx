/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { OrgModelPriceFields, PriceError } from '../org-models/org-model-extra-fields'
import type { PriceFields } from '../org-models/org-model-pricing'

/**
 * An agent's prices in USD per 1M tokens.
 * `isInvalid` shows the error under the fields.
 */
export const AgentPriceFields = ({
  idPrefix,
  legend,
  fields,
  onChange,
  isInvalid,
  disabled,
}: {
  idPrefix: string
  legend: string
  fields: PriceFields
  onChange: (fields: PriceFields) => void
  isInvalid: boolean
  disabled?: boolean
}) => {
  const { t } = useLingui()
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <OrgModelPriceFields
        idPrefix={idPrefix}
        legend={legend}
        fields={fields}
        onChange={(field, value) => onChange({ ...fields, [field]: value })}
        disabled={disabled}
        cacheReadHelp={t`Leave this blank to bill cache reads at the input price.`}
        error={isInvalid && <PriceError />}
      />
    </div>
  )
}
