/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { I18n } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { SiAnthropic } from '@icons-pack/react-simple-icons'
import { Server } from 'lucide-react'

import openAiLogoSrc from '@/assets/openai.svg'
import { AppLogo } from '@/components/app-logo'
import { ProviderBrandLogo } from '@/components/provider-brand-logo'
import { IconTile } from '@/components/settings/icon-tile'
import { cn } from '@/lib/utils'
import { useAppName } from '@/lib/branding-selectors'
import { providerDisplayName } from '@/settings/connections/display'
import type { Model } from '@/types'
import { orgCreatableProviders } from '@shared/org-connections'

/**
 * The one provider label that is copy rather than a brand name. An org model on a `custom` connection reads
 * "OpenAI-compatible" instead, as the connection panels name it.
 */
export const customProviderLabel = msg`Custom`

/** An org model's provider while this device doesn't know its connection's type yet. */
const organizationProviderLabel = msg`Organization`

// Brand names, deliberately not translated, in provider-picker menu order.
// Managed models take the deployment's app name and `custom` is copy, so those
// two are resolved by `getProviderLabel`; any other new provider must be added
// here or `getProviderLabel` fails to compile.
const providerBrandNames: Record<Exclude<Model['provider'], 'thunderbolt' | 'custom'>, string> = {
  tinfoil: 'Tinfoil',
  otari: 'Otari',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
}

/** Every provider, in provider-picker menu order: managed models first, custom last. */
export const providerPickerOrder: Model['provider'][] = [
  'thunderbolt',
  ...(Object.keys(providerBrandNames) as (keyof typeof providerBrandNames)[]),
  'custom',
]

/**
 * A provider's display name: the deployment's app name for managed models,
 * translated copy for `custom`, else the brand name.
 *
 * @param i18n - For the `custom` label.
 * @param provider - The provider to name.
 * @param appName - The deployment's app name, from `useAppName()`.
 */
export const getProviderLabel = (i18n: I18n, provider: Model['provider'], appName: string): string => {
  if (provider === 'thunderbolt') {
    return appName
  }
  if (provider === 'custom') {
    return i18n._(customProviderLabel)
  }
  return providerBrandNames[provider]
}

type PresentedModel = Pick<Model, 'provider' | 'isSystem' | 'orgProvider'>

/** An org model runs through the backend as `thunderbolt`, but shows its connection's provider. */
const isOrgModel = (model: PresentedModel): boolean => model.orgProvider !== undefined

/** System-managed Tinfoil is a Thunderbolt product; Tinfoil is only its transport. */
const isThunderboltManagedModel = (model: PresentedModel): boolean =>
  model.provider === 'thunderbolt' || (model.provider === 'tinfoil' && model.isSystem === 1)

/** An org model's mark: the brand the device draws for its connection's type, else a server. */
const OrgProviderIcon = ({ provider, className }: { provider: Model['orgProvider']; className?: string }) => {
  const iconBrand = provider ? orgCreatableProviders[provider].iconBrand : null
  if (iconBrand) {
    return <ModelProviderIcon model={{ provider: iconBrand, isSystem: 0 }} className={className} />
  }
  return <Server className={cn('size-5 text-muted-foreground', className)} aria-hidden="true" />
}

/** Provider mark shared by compact model selectors and settings icon tiles. */
export const ModelProviderIcon = ({ model, className }: { model: PresentedModel; className?: string }) => {
  if (isOrgModel(model)) {
    return <OrgProviderIcon provider={model.orgProvider} className={className} />
  }
  if (isThunderboltManagedModel(model)) {
    return <AppLogo size={20} alt="" className={className} />
  }
  switch (model.provider) {
    case 'openai':
      return <img src={openAiLogoSrc} alt="" className={cn('size-5 dark:invert', className)} />
    case 'anthropic':
      return <SiAnthropic className={cn('size-5', className)} aria-hidden="true" />
    case 'openrouter':
    case 'tinfoil':
    case 'otari':
      return <ProviderBrandLogo provider={model.provider} className={cn('size-5', className)} />
    case 'custom':
      return <Server className={cn('size-5 text-muted-foreground', className)} aria-hidden="true" />
    case 'thunderbolt':
      // Unreachable — isThunderboltManagedModel covers it — but keeps the
      // switch exhaustive.
      return null
  }
}

/** Provider logo in the standard settings icon tile (Thunderbolt-branded for managed models). */
export const ModelProviderIconTile = ({ model }: { model: PresentedModel }) => (
  <IconTile>
    <ModelProviderIcon model={model} />
  </IconTile>
)

/** Compact, labeled mark that distinguishes otherwise identically named models. */
export const ModelProviderMark = ({ model }: { model: PresentedModel & Pick<Model, 'connectionName'> }) => {
  const { i18n } = useLingui()
  const appName = useAppName()
  const label = getProviderDisplay(i18n, model, appName)
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center">
      <ModelProviderIcon model={model} className="size-3.5" />
    </span>
  )
}

/**
 * An org model's provider label: its connection's provider, named as the connection panels name it,
 * or "Organization" while that is unknown.
 */
const getOrgProviderLabel = (i18n: I18n, provider: Model['orgProvider']): string => {
  if (!provider) {
    return i18n._(organizationProviderLabel)
  }
  return providerDisplayName(i18n, { id: provider, name: orgCreatableProviders[provider].name })
}

/**
 * Provider label for a model: managed models, system Tinfoil included, carry the app name, and an
 * org model its connection's provider.
 *
 * @param i18n - For the `custom` and "Organization" labels.
 * @param model - The model to label.
 * @param appName - The deployment's app name, from `useAppName()`.
 */
export const getProviderDisplay = (
  i18n: I18n,
  model: PresentedModel & Pick<Model, 'connectionName'>,
  appName: string,
): string => {
  if (isOrgModel(model)) {
    return getOrgProviderLabel(i18n, model.orgProvider)
  }
  const provider = getProviderLabel(i18n, isThunderboltManagedModel(model) ? 'thunderbolt' : model.provider, appName)
  return model.connectionName && model.connectionName !== provider && !isThunderboltManagedModel(model)
    ? `${provider} · ${model.connectionName}`
    : provider
}
