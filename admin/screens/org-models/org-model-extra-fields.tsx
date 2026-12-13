/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { LabelTooltip } from '../../components/form-field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { orgModelVisibilities, type OrgModelVisibility } from '@shared/org-models'
import { orgModelVisibilityLabels } from './org-model-visibility-labels'
import type { PriceFields } from './org-model-pricing'

/** Who sees the model: everyone, or only members. */
export const OrgModelVisibilitySelect = ({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string
  value: OrgModelVisibility
  onChange: (value: OrgModelVisibility) => void
  disabled?: boolean
}) => {
  const { i18n } = useLingui()
  return (
    <div className="flex shrink-0 flex-col gap-2">
      <Label htmlFor={id}>
        <Trans>Visibility</Trans>
      </Label>
      <Select value={value} onValueChange={(next) => onChange(next as OrgModelVisibility)} disabled={disabled}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {orgModelVisibilities.map((visibility) => (
            <SelectItem key={visibility} value={visibility}>
              {i18n._(orgModelVisibilityLabels[visibility])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

const PriceInput = ({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) => (
  <div className="flex min-w-0 flex-1 flex-col gap-1">
    <Label htmlFor={id}>{label}</Label>
    <Input
      id={id}
      type="number"
      inputMode="decimal"
      min={0}
      step="any"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
    />
  </div>
)

/** A model's input, output and cache read prices, in USD per 1M tokens. `idPrefix` keeps the ids of several models apart. */
export const OrgModelPriceFields = ({
  idPrefix,
  legend,
  fields,
  onChange,
  disabled,
}: {
  idPrefix: string
  /** Names the group, so several models' fields are told apart. */
  legend: string
  fields: PriceFields
  onChange: (field: keyof PriceFields, value: string) => void
  disabled?: boolean
}) => {
  const { t } = useLingui()
  return (
    <fieldset className="flex shrink-0 flex-col gap-2 rounded-xl border p-2">
      <legend className="flex items-center gap-1.5 px-1 text-sm font-medium">
        {legend}
        <LabelTooltip>
          <Trans>USD per 1M tokens</Trans>
        </LabelTooltip>
      </legend>
      <div className="flex flex-col gap-2">
        <PriceInput
          id={`${idPrefix}-input`}
          label={t`Input price`}
          value={fields.input}
          onChange={(value) => onChange('input', value)}
          disabled={disabled}
        />
        <PriceInput
          id={`${idPrefix}-output`}
          label={t`Output price`}
          value={fields.output}
          onChange={(value) => onChange('output', value)}
          disabled={disabled}
        />
        <PriceInput
          id={`${idPrefix}-cache-read`}
          label={t`Cache read price`}
          value={fields.cacheRead}
          onChange={(value) => onChange('cacheRead', value)}
          disabled={disabled}
        />
      </div>
    </fieldset>
  )
}
