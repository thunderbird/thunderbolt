/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { maxOrgModelPriceUsdPerMTok } from '@shared/org-models'
import { useFormatters } from '@/i18n/use-formatters'
import { OrgModelPriceFields } from '../org-models/org-model-extra-fields'
import type { PriceFields } from '../org-models/org-model-pricing'

/**
 * An agent's or pipeline's input and output price, in USD per 1M tokens, both optional on a new agent.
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
  const max = useFormatters().number(maxOrgModelPriceUsdPerMTok)
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <OrgModelPriceFields
        idPrefix={idPrefix}
        legend={legend}
        fields={fields}
        onChange={(field, value) => onChange({ ...fields, [field]: value })}
        disabled={disabled}
        hideCacheRead
        error={
          isInvalid && (
            <Trans>
              Enter both prices as plain numbers from 0 to {max}, with a period for decimals. Enter 0 for a free agent.
            </Trans>
          )
        }
      />
    </div>
  )
}
