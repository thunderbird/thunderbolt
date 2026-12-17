/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { ThemeModeToggleGroup } from '@/components/theme-toggle-group'
import { SectionCard } from '@/components/ui/section-card'
import { defaultRadiusRem } from '@shared/branding'
import { FormGroup } from '../../components/form-field'
import { themePath } from './branding-draft'
import { lengthSpecs } from './branding-fields'
import type { BrandingPageModel } from './use-branding-page-state'
import { LengthField } from './length-field'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

/** The app's default corner radius, shown until the admin sets one. */
const defaultRadius = `${defaultRadiusRem}rem`

/** A single rounded corner drawn at the given radius, so the number reads as a shape. */
const RadiusGlyph = ({ radius }: { radius: string }) => (
  <div aria-hidden className="size-10 shrink-0 rounded-md bg-muted/60 p-2">
    <div
      className="size-full border-l-2 border-t-2 border-foreground/70"
      style={{ borderTopLeftRadius: `min(${radius}, 1.5rem)` }}
    />
  </div>
)

/** Default theme mode, corner radius and letter spacing. */
export const AppearanceSection = ({ form }: { form: BrandingPageModel }) => {
  const { t } = useLingui()
  const radiusPath = themePath('radius')
  const spacingPath = themePath('letter-spacing')

  return (
    <SectionCard
      title={t`Appearance`}
      action={
        form.hasValues('appearance') ? (
          <ResetSectionButton section={t`Appearance`} onClick={() => form.resetSection('appearance')} />
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <FormGroup title={t`Default theme mode`}>
          <ThemeModeToggleGroup
            aria-label={t`Default theme mode`}
            value={form.values.defaultThemeMode ?? 'system'}
            onValueChange={(mode) => form.setText('defaultThemeMode', mode === 'system' ? undefined : mode)}
          />
        </FormGroup>
        <SectionDivider />
        <div className="grid gap-6 md:grid-cols-2">
          <LengthField
            id="branding-radius"
            label={t`Corner radius`}
            placeholder={String(defaultRadiusRem)}
            {...lengthSpecs.radius}
            {...form.length(radiusPath, 'radius')}
            error={form.errors[radiusPath]}
            adornment={<RadiusGlyph radius={form.validText(radiusPath) ?? defaultRadius} />}
          />
          <LengthField
            id="branding-letter-spacing"
            label={t`Letter spacing`}
            placeholder="0"
            {...lengthSpecs['letter-spacing']}
            {...form.length(spacingPath, 'letter-spacing')}
            error={form.errors[spacingPath]}
          />
        </div>
      </div>
    </SectionCard>
  )
}
