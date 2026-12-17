/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { SettingsPageShell } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { floatingFormFooterClass, FormFooter, pageStickyFormFooterClass } from '@/components/ui/form-footer'
import { PageHeader } from '@/components/ui/page-header'
import { cn } from '@/lib/utils'
import { AppearanceSection } from './appearance-section'
import { ColorsSection } from './colors-section'
import { IdentitySection } from './identity-section'
import { LinksSection } from './links-section'
import { ResetAllButton } from './reset-all-button'
import { ShadowsSection } from './shadows-section'
import { TypographySection } from './typography-section'

/**
 * Admin → Branding: the deployment's name, logos and theme. Laid out like Preferences, scrolling as one
 * page under the floating header, rather than in the admin list frame.
 */
export const BrandingPage = () => {
  const { t } = useLingui()

  return (
    <SettingsPageShell className={cn('gap-6', pageStickyFormFooterClass, floatingFormFooterClass)}>
      <PageHeader title={t`Branding`} />
      <IdentitySection />
      <div className="h-6" />
      <AppearanceSection />
      <div className="h-6" />
      <ColorsSection />
      <div className="h-6" />
      <TypographySection />
      <div className="h-6" />
      <ShadowsSection />
      <div className="h-6" />
      <LinksSection />
      <FormFooter className="items-center">
        <ResetAllButton />
        <Button variant="ghost" disabled>
          <Trans>Discard</Trans>
        </Button>
        <Button disabled>
          <Trans>Save changes</Trans>
        </Button>
      </FormFooter>
    </SettingsPageShell>
  )
}
