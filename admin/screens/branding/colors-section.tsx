/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useFormatters } from '@/i18n/use-formatters'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { SectionCard } from '@/components/ui/section-card'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import type { BrandingColorToken, BrandingModeTokens } from '@shared/branding'
import { colorTokenGroups, colorTokenLabels, mainColorTokens, unsetTokenHint } from './branding-fields'
import { ColorField } from './color-field'
import type { BrandingPageModel } from './use-branding-page-state'
import { EditingModeToggle } from './editing-mode-toggle'
import { ResetSectionButton } from './reset-section-button'
import { SectionDivider } from './section-divider'

const otherColorCount = colorTokenGroups.reduce((count, group) => count + group.tokens.length, 0)

const ColorGrid = ({
  tokens,
  modeTokens,
  form,
}: {
  tokens: readonly BrandingColorToken[]
  modeTokens: BrandingModeTokens
  form: BrandingPageModel
}) => {
  const { i18n } = useLingui()
  return (
    <div className="grid gap-x-6 gap-y-5 md:grid-cols-2">
      {tokens.map((token) => {
        const path = form.colorPath(token)
        return (
          <ColorField
            key={token}
            id={`branding-color-${token}`}
            label={i18n._(colorTokenLabels[token])}
            token={token}
            value={modeTokens[token]}
            placeholder={i18n._(unsetTokenHint(token, modeTokens))}
            onChange={(value) => form.setText(path, value)}
            onClear={() => form.setText(path, undefined)}
            error={form.errors[path]}
          />
        )
      })}
    </div>
  )
}

/** The theme's colors for one mode at a time: the main ones up front, the rest folded away by group. */
export const ColorsSection = ({ form }: { form: BrandingPageModel }) => {
  const { t, i18n } = useLingui()
  const formatters = useFormatters()
  const formattedColorCount = formatters.number(otherColorCount)
  const modeTokens: BrandingModeTokens = form.values.cssVars?.[form.editingMode] ?? {}

  return (
    <SectionCard
      title={t`Colors`}
      action={
        form.hasValues('colors') ? (
          <ResetSectionButton section={t`Colors`} onClick={() => form.resetSection('colors')} />
        ) : undefined
      }
    >
      <div className="flex flex-col gap-6">
        <EditingModeToggle value={form.editingMode} onValueChange={form.setEditingMode} />
        <SectionDivider />
        <ColorGrid tokens={mainColorTokens} modeTokens={modeTokens} form={form} />
        <Accordion type="single" collapsible className="-mx-6 -mb-6 border-t border-border">
          <AccordionItem value="all-colors" className="border-b-0">
            <AccordionTrigger className="px-6 py-4 text-sm font-medium hover:no-underline">
              <Trans>All colors · {formattedColorCount}</Trans>
            </AccordionTrigger>
            <AccordionContent className="flex flex-col gap-8 px-6 pt-2 pb-6">
              {colorTokenGroups.map((group) => (
                <section key={group.id} aria-labelledby={`branding-colors-${group.id}`} className="flex flex-col gap-4">
                  <SettingsSectionLabel id={`branding-colors-${group.id}`}>{i18n._(group.label)}</SettingsSectionLabel>
                  <ColorGrid tokens={group.tokens} modeTokens={modeTokens} form={form} />
                </section>
              ))}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </div>
    </SectionCard>
  )
}
