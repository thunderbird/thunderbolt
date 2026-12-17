/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { useLingui } from '@lingui/react/macro'
import { SectionCard } from '@/components/ui/section-card'
import { shadowDefaults } from '@/lib/branding'
import { lengthSpecs } from './branding-fields'
import { ColorField } from './color-field'
import { EditingModeToggle } from './editing-mode-toggle'
import { LengthField } from './length-field'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

type ShadowValues = typeof shadowDefaults

/** The CSS `box-shadow` the shadow parameters describe, as the app builds its base shadow. */
const toBoxShadow = (shadow: ShadowValues) =>
  `${shadow['shadow-offset-x']} ${shadow['shadow-offset-y']} ${shadow['shadow-blur']} ${shadow['shadow-spread']} color-mix(in srgb, ${shadow['shadow-color']} ${Number(shadow['shadow-opacity']) * 100}%, transparent)`

/** A card lifted by the shadow, so the numbers read as depth. */
const ShadowSample = ({ shadow }: { shadow: ShadowValues }) => (
  <div aria-hidden className="flex items-center justify-center rounded-lg bg-muted/50 p-6 max-md:order-first">
    <div className="size-20 rounded-xl bg-card" style={{ boxShadow: toBoxShadow(shadow) }} />
  </div>
)

/** The shadow parameters for one mode; the app derives its whole shadow scale from them. */
export const ShadowsSection = () => {
  const { t } = useLingui()

  return (
    <SectionCard title={t`Shadows`} action={<ResetSectionButton />}>
      <div className="flex flex-col gap-6">
        <EditingModeToggle />
        <SectionDivider />
        <div className="flex flex-col gap-6 md:flex-row md:items-start">
          <div className="grid flex-1 gap-x-6 gap-y-5 md:grid-cols-2">
            <ColorField
              id="branding-shadow-color"
              label={t`Color`}
              token="shadow-color"
              placeholder={shadowDefaults['shadow-color']}
            />
            <LengthField
              id="branding-shadow-opacity"
              label={t`Opacity`}
              placeholder="10"
              {...lengthSpecs['shadow-opacity']}
            />
            <LengthField id="branding-shadow-blur" label={t`Blur`} placeholder="3" {...lengthSpecs['shadow-blur']} />
            <LengthField
              id="branding-shadow-spread"
              label={t`Spread`}
              placeholder="0"
              {...lengthSpecs['shadow-spread']}
            />
            <LengthField
              id="branding-shadow-offset-x"
              label={t`Offset X`}
              placeholder="0"
              {...lengthSpecs['shadow-offset-x']}
            />
            <LengthField
              id="branding-shadow-offset-y"
              label={t`Offset Y`}
              placeholder="1"
              {...lengthSpecs['shadow-offset-y']}
            />
          </div>
          <ShadowSample shadow={shadowDefaults} />
        </div>
      </div>
    </SectionCard>
  )
}
