/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { SettingsPageShell } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { floatingFormFooterClass, FormFooter, pageStickyFormFooterClass } from '@/components/ui/form-footer'
import { PageHeader } from '@/components/ui/page-header'
import { cn } from '@/lib/utils'
import { DiscardCreateDialog } from '@/skills/discard-create-dialog'
import { InlineError } from '../../components/inline-error'
import { ListSkeleton } from '../../components/list-skeleton'
import { AppearanceSection } from './appearance-section'
import { ColorsSection } from './colors-section'
import { IdentitySection } from './identity-section'
import { LinksSection } from './links-section'
import { ResetAllButton } from './reset-all-button'
import { ShadowsSection } from './shadows-section'
import { TypographySection } from './typography-section'
import { useBrandingPageState } from './use-branding-page-state'

const sections = ['identity', 'appearance', 'colors', 'typography', 'shadows', 'links'] as const

/**
 * Admin → Branding: the deployment's name, logos and theme. Laid out like Preferences, scrolling as one
 * page under the floating header, rather than in the admin list frame.
 */
export const BrandingPage = () => {
  const { t } = useLingui()
  const form = useBrandingPageState()

  return (
    <SettingsPageShell className={cn('gap-6', pageStickyFormFooterClass, floatingFormFooterClass)}>
      <PageHeader title={t`Branding`} />
      {form.query.data ? (
        <>
          <IdentitySection form={form} />
          <div className="h-6" />
          <AppearanceSection form={form} />
          <div className="h-6" />
          <ColorsSection form={form} />
          <div className="h-6" />
          <TypographySection form={form} />
          <div className="h-6" />
          <ShadowsSection form={form} />
          <div className="h-6" />
          <LinksSection form={form} />
        </>
      ) : form.query.error ? (
        <InlineError error={form.query.error} />
      ) : (
        <ListSkeleton rows={3} />
      )}
      <FormFooter className="items-center">
        <ResetAllButton onReset={form.resetAll} disabled={!sections.some(form.hasValues)} />
        <InlineError error={form.footerError} message={form.footerNotice} className="min-w-0 flex-1 truncate" />
        <Button variant="ghost" disabled={!form.dirty || form.isSaving} onClick={form.discard}>
          <Trans>Discard</Trans>
        </Button>
        <Button disabled={!form.canSave} isLoading={form.isSaving} onClick={form.save}>
          <Trans>Save changes</Trans>
        </Button>
      </FormFooter>
      <DiscardCreateDialog
        open={form.leaveBlocker.state === 'blocked'}
        title={t`Leave without saving?`}
        description={t`Your changes won't be saved.`}
        onOpenChange={(open) => !open && form.leaveBlocker.state === 'blocked' && form.leaveBlocker.reset()}
        onConfirm={() => form.leaveBlocker.state === 'blocked' && form.leaveBlocker.proceed()}
      />
    </SettingsPageShell>
  )
}
