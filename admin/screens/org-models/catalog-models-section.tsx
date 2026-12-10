/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans } from '@lingui/react/macro'
import { SettingsSectionLabel } from '@/components/settings/settings-list'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type { OrgCatalogModel } from '@shared/org-catalog-models'
import { InlineError } from '../../components/inline-error'
import { getOrgProviderDefinition } from '../org-connections/org-provider-definitions'
import { useCatalogModels } from './use-catalog-models'

/** A built-in model's line when the deployment connection it runs on is missing or off. */
const ConnectionNotice = ({ model }: { model: OrgCatalogModel }) => {
  if (model.connection?.enabled) {
    return null
  }
  const provider = getOrgProviderDefinition(model.provider).name
  return (
    <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
      <Trans>Needs the {provider} connection.</Trans>
    </p>
  )
}

/**
 * The built-in models, each with a switch that applies to everyone, people who aren't members included. Its list
 * is static, so it has no empty state, and no switch renders until the list arrives.
 */
export const CatalogModelsSection = () => {
  const { list, toggle } = useCatalogModels()
  if (!list.data) {
    return <InlineError error={list.error} />
  }
  return (
    <section aria-labelledby="catalog-models-title" className="mt-4 flex flex-col gap-2">
      <div className="flex flex-col gap-1">
        <SettingsSectionLabel id="catalog-models-title">
          <Trans>Built-in models</Trans>
        </SettingsSectionLabel>
        <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
          <Trans>Turned off for everyone, including people who aren't members.</Trans>
        </p>
      </div>
      <ul className="flex flex-col gap-4">
        {list.data.map((model) => (
          <li key={model.slug} className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={`catalog-model-${model.slug}`}>{model.name}</Label>
              {model.description && (
                <p className="text-[length:var(--font-size-sm)] text-muted-foreground">{model.description}</p>
              )}
              <ConnectionNotice model={model} />
            </div>
            <Switch
              id={`catalog-model-${model.slug}`}
              checked={model.enabled}
              disabled={toggle.isPending}
              onCheckedChange={(enabled) => toggle.mutate({ slug: model.slug, enabled })}
            />
          </li>
        ))}
      </ul>
      <InlineError error={toggle.error} />
    </section>
  )
}
