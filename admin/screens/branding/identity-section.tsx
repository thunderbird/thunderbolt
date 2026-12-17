/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { Input } from '@/components/ui/input'
import { SectionCard } from '@/components/ui/section-card'
import { resolveAppName } from '@shared/branding'
import { FormField } from '../../components/form-field'
import { LogoUpload } from './logo-upload'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

const appNameMaxLength = 60

/** App name and the light and dark logos. */
export const IdentitySection = () => {
  const { t } = useLingui()

  return (
    <SectionCard title={t`Identity`} action={<ResetSectionButton />}>
      <div className="flex flex-col gap-6">
        <FormField id="branding-app-name" label={t`App name`}>
          <Input id="branding-app-name" maxLength={appNameMaxLength} placeholder={resolveAppName(undefined)} />
        </FormField>
        <SectionDivider />
        <div className="grid gap-4 md:grid-cols-2">
          <LogoUpload id="branding-logo-light" label={t`Light logo`} mode="light" />
          <LogoUpload id="branding-logo-dark" label={t`Dark logo (optional)`} mode="dark" />
        </div>
      </div>
    </SectionCard>
  )
}
