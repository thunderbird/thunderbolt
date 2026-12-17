/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Input } from '@/components/ui/input'
import { SectionCard } from '@/components/ui/section-card'
import { describedBy, FormField } from '../../components/form-field'
import { ResetSectionButton } from './reset-section-button'
import type { BrandingPageModel } from './use-branding-page-state'

type LinkFieldProps = {
  id: string
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  error?: string
}

const LinkField = ({ id, label, placeholder, value, onChange, error }: LinkFieldProps) => (
  <FormField id={id} label={label} error={error}>
    {/* Not type="url": Support also takes a mailto: address. */}
    <Input
      id={id}
      type="text"
      inputMode="url"
      spellCheck={false}
      autoComplete="off"
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      state={error ? 'error' : undefined}
      aria-describedby={describedBy(id, { error })}
    />
  </FormField>
)

/** Where the app's privacy, terms and support links point. */
export const LinksSection = ({ form }: { form: BrandingPageModel }) => {
  const { t } = useLingui()
  const link = (key: 'privacyPolicy' | 'termsOfService' | 'support') => ({
    value: form.text(`links.${key}`) ?? '',
    onChange: (value: string) => form.setText(`links.${key}`, value),
    error: form.errors[`links.${key}`],
  })

  return (
    <SectionCard
      title={t`Links`}
      action={
        form.hasValues('links') ? (
          <ResetSectionButton section={t`Links`} onClick={() => form.resetSection('links')} />
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <p className="text-sm text-muted-foreground">
          <Trans>Leave empty to use the default links.</Trans>
        </p>
        <LinkField
          id="branding-link-privacy"
          label={t`Privacy policy`}
          placeholder="https://…"
          {...link('privacyPolicy')}
        />
        <LinkField
          id="branding-link-terms"
          label={t`Terms of service`}
          placeholder="https://…"
          {...link('termsOfService')}
        />
        <LinkField
          id="branding-link-support"
          label={t`Support`}
          placeholder={t`https://… or mailto:…`}
          {...link('support')}
        />
      </div>
    </SectionCard>
  )
}
