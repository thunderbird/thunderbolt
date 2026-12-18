/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { ExternalLink } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { SectionCard } from '@/components/ui/section-card'
import type { BrandingFontToken } from '@shared/branding'
import { describedBy, FormField } from '../../components/form-field'
import { themePath } from './branding-draft'
import { FontStatus } from './font-status'
import { ResetSectionButton } from './reset-section-button'
import type { BrandingPageModel } from './use-branding-page-state'

const fontFields: { token: BrandingFontToken; label: MessageDescriptor; placeholder: MessageDescriptor | string }[] = [
  { token: 'font-sans', label: msg`Body`, placeholder: msg`System sans-serif` },
  { token: 'font-heading', label: msg`Headings`, placeholder: 'Mozilla Headline' },
  { token: 'font-mono', label: msg`Code`, placeholder: msg`System monospace` },
  { token: 'font-serif', label: msg`Serif`, placeholder: msg`System serif` },
]

/** The four font slots, each a CSS font list whose first family downloads from Google Fonts. */
export const TypographySection = ({ form }: { form: BrandingPageModel }) => {
  const { t, i18n } = useLingui()

  return (
    <SectionCard
      title={t`Typography`}
      action={
        form.hasValues('typography') ? (
          <ResetSectionButton section={t`Typography`} onClick={() => form.resetSection('typography')} />
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <p className="text-sm text-muted-foreground">
          <Trans>A comma-separated list of fonts. The first name is downloaded from Google Fonts.</Trans>{' '}
          <a
            href="https://fonts.google.com"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
          >
            <Trans>Browse Google Fonts</Trans>
            <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </p>
        <div className="grid gap-6 md:grid-cols-2">
          {fontFields.map(({ token, label, placeholder }) => {
            const path = themePath(token)
            const error = form.errors[path]
            const status = form.fontStatusFor(token)
            return (
              <FormField
                key={token}
                id={`branding-${token}`}
                label={
                  status ? (
                    <span className="inline-flex items-center gap-2">
                      {i18n._(label)}
                      <FontStatus status={status} />
                    </span>
                  ) : (
                    i18n._(label)
                  )
                }
                error={error}
              >
                <Input
                  id={`branding-${token}`}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={typeof placeholder === 'string' ? placeholder : i18n._(placeholder)}
                  value={form.text(path) ?? ''}
                  onChange={(event) => form.setText(path, event.target.value)}
                  state={error ? 'error' : undefined}
                  aria-describedby={describedBy(`branding-${token}`, { error })}
                />
              </FormField>
            )
          })}
        </div>
      </div>
    </SectionCard>
  )
}
