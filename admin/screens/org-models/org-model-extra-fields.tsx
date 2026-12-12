/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import { LabelTooltip } from '../../components/form-field'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { OrgModelVisibility } from '@shared/org-models'
import { hasTooManyDecimals, type PriceFields } from './org-model-pricing'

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
}) => (
  <div className="flex shrink-0 flex-col gap-2">
    <Label htmlFor={id}>
      <Trans>Visibility</Trans>
    </Label>
    <Select value={value} onValueChange={(next) => onChange(next as OrgModelVisibility)} disabled={disabled}>
      <SelectTrigger id={id} className="w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="everyone">
          <Trans>Everyone</Trans>
        </SelectItem>
        <SelectItem value="members">
          <Trans>Members only</Trans>
        </SelectItem>
      </SelectContent>
    </Select>
  </div>
)

/**
 * A text input, not `type="number"`: a number input rewrites what is typed (`1,5` becomes 15, `abc` and `1e`
 * read as empty) before validation sees it, which would turn a typo into a different rate.
 */
const PriceInput = ({
  id,
  label,
  value,
  onChange,
  disabled,
  error,
}: {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  /** The id of the error shown for the group, set while the group is invalid. */
  error?: string
}) => (
  <div className="flex min-w-0 flex-1 flex-col gap-1">
    <Label htmlFor={id}>{label}</Label>
    <Input
      id={id}
      type="text"
      inputMode="decimal"
      autoComplete="off"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      aria-invalid={!!error}
      aria-describedby={error}
    />
  </div>
)

/**
 * A model's input, output and cache read prices, in USD per 1M tokens. `idPrefix` keeps the ids of several
 * models apart. `error` shows under the group and is tied to its inputs. Agents and pipelines have no
 * cache read price, so they set `hideCacheRead`.
 */
export const OrgModelPriceFields = ({
  idPrefix,
  legend,
  fields,
  onChange,
  disabled,
  hideCacheRead,
  error: formError,
}: {
  idPrefix: string
  /** Names the group, so several models' fields are told apart. */
  legend: string
  fields: PriceFields
  onChange: (field: keyof PriceFields, value: string) => void
  disabled?: boolean
  hideCacheRead?: boolean
  /** The form's complaint; a price finer than the ledger stores gets its own, shown instead. */
  error?: ReactNode
}) => {
  const { t } = useLingui()
  const error = hasTooManyDecimals(fields) ? (
    <Trans>Use at most 3 decimal places. A finer price can't be stored exactly.</Trans>
  ) : (
    formError
  )
  const errorId = error ? `${idPrefix}-error` : undefined
  return (
    <>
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
            error={errorId}
          />
          <PriceInput
            id={`${idPrefix}-output`}
            label={t`Output price`}
            value={fields.output}
            onChange={(value) => onChange('output', value)}
            disabled={disabled}
            error={errorId}
          />
          {!hideCacheRead && (
            <PriceInput
              id={`${idPrefix}-cache-read`}
              label={t`Cache read price`}
              value={fields.cacheRead}
              onChange={(value) => onChange('cacheRead', value)}
              disabled={disabled}
              error={errorId}
            />
          )}
        </div>
      </fieldset>
      {error && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </>
  )
}
