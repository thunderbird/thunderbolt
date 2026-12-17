/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { ThemeModeToggleGroup } from '@/components/theme-toggle-group'
import { SectionCard } from '@/components/ui/section-card'
import { FormGroup } from '../../components/form-field'
import { lengthSpecs } from './branding-fields'
import { LengthField } from './length-field'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

/** The app's default corner radius, shown until the admin sets one. */
const defaultRadius = '0.625rem'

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
export const AppearanceSection = () => {
  const { t } = useLingui()

  return (
    <SectionCard title={t`Appearance`} action={<ResetSectionButton />}>
      <div className="flex flex-col gap-6">
        <FormGroup title={t`Default theme mode`}>
          <ThemeModeToggleGroup aria-label={t`Default theme mode`} defaultValue="system" />
        </FormGroup>
        <SectionDivider />
        <div className="grid gap-6 md:grid-cols-2">
          <LengthField
            id="branding-radius"
            label={t`Corner radius`}
            placeholder="0.625"
            {...lengthSpecs.radius}
            adornment={<RadiusGlyph radius={defaultRadius} />}
          />
          <LengthField
            id="branding-letter-spacing"
            label={t`Letter spacing`}
            placeholder="0"
            {...lengthSpecs['letter-spacing']}
          />
        </div>
      </div>
    </SectionCard>
  )
}
