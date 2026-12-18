/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Input } from '@/components/ui/input'
import { SectionCard } from '@/components/ui/section-card'
import { nameMaxLength, resolveAppName } from '@shared/branding'
import { describedBy, FormField } from '../../components/form-field'
import type { BrandingPageModel } from './use-branding-page-state'
import { LogoUpload } from './logo-upload'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

/** App name and the light and dark logos. */
export const IdentitySection = ({ form }: { form: BrandingPageModel }) => {
  const { t } = useLingui()
  const error = form.errors.appName

  return (
    <SectionCard
      title={t`Identity`}
      action={
        form.hasValues('identity') ? (
          <ResetSectionButton section={t`Identity`} onClick={() => form.resetSection('identity')} />
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <FormField id="branding-app-name" label={t`App name`} error={error}>
          <Input
            id="branding-app-name"
            maxLength={nameMaxLength}
            placeholder={resolveAppName(undefined)}
            value={form.text('appName') ?? ''}
            onChange={(event) => form.setText('appName', event.target.value)}
            state={error ? 'error' : undefined}
            aria-describedby={describedBy('branding-app-name', { error })}
          />
        </FormField>
        <SectionDivider />
        <div className="grid gap-4 md:grid-cols-2">
          <LogoUpload
            id="branding-logo-light"
            label={t`Light logo`}
            mode="light"
            file={form.logo('light')}
            onSelect={(file) => form.selectLogo('light', file)}
            onRemove={() => form.removeLogo('light')}
          />
          <LogoUpload
            id="branding-logo-dark"
            label={t`Dark logo (optional)`}
            mode="dark"
            file={form.logo('dark')}
            onSelect={(file) => form.selectLogo('dark', file)}
            onRemove={() => form.removeLogo('dark')}
          />
        </div>
      </div>
    </SectionCard>
  )
}
