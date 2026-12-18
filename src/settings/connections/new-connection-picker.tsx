/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Filter, Plug } from 'lucide-react'
import { useId, useState } from 'react'
import { DetailHeaderToolbar } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuLabel,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { IconTile } from '@/components/settings/icon-tile'
import {
  SettingsGroup,
  settingsRowBoxClass,
  settingsRowDescriptionClass,
  settingsRowTitleClass,
} from '@/components/settings/settings-list'
import { cn } from '@/lib/utils'
import { type ProviderDefinition, providerDefinitions } from '@/providers/registry'
import type { Integration } from './types'
import type { ProviderCapability, ProviderType } from '@/providers/types'
import type { ConnectionProviderId } from '@/providers/catalog'
import { ProviderConnectionIcon } from './provider-connection-icon'
import { memoryMcpProviders, type MemoryMcpProviderId } from '@/memory/providers'
import { MemoryProviderLogo } from '@/components/memory-provider-logo'
import {
  memoryProvidersUnavailableMessage,
  useMemoryProvidersUnavailable,
} from '@/settings/memory-connections/use-memory-providers-unavailable'

/** The connection types the Filter menu offers. */
type ConnectionFilterType = 'models' | 'search' | 'productivity' | 'memory'

const defaultFilterTypes: readonly ConnectionFilterType[] = ['models', 'search', 'productivity', 'memory']

/** The providers offered: the device's registry by default, or the caller's, each picked as its own id type. */
type ProviderChoices<Id extends ConnectionProviderId> =
  | { definitions?: undefined; onProvider: (provider: ProviderType) => void }
  | { definitions: readonly ProviderDefinition<Id>[]; onProvider: (provider: Id) => void }

/** Each offered provider with the pick that hands its id to the caller. */
const providerChoices = <Id extends ConnectionProviderId>(choices: ProviderChoices<Id>) =>
  choices.definitions
    ? choices.definitions.map((definition) => ({ definition, select: () => choices.onProvider(definition.id) }))
    : providerDefinitions.map((definition) => ({ definition, select: () => choices.onProvider(definition.id) }))

type NewConnectionPickerProps<Id extends ConnectionProviderId> = ProviderChoices<Id> & {
  onMcp?: () => void
  integrations?: Integration[]
  onIntegration?: (id: string) => void
  onMemoryProvider?: (id: MemoryMcpProviderId) => void
  memoryOnly?: boolean
  otariEnabled?: boolean
  capability?: ProviderCapability
  /** The Filter menu's types; with fewer than two there is nothing to filter, so it is hidden. */
  filterTypes?: readonly ConnectionFilterType[]
}

/** One entry point for AI providers, search providers, and existing MCP setup. */
export const NewConnectionPicker = <Id extends ConnectionProviderId>(props: NewConnectionPickerProps<Id>) => {
  const {
    onMcp,
    integrations = [],
    onIntegration,
    onMemoryProvider,
    memoryOnly = false,
    capability,
    otariEnabled = false,
    filterTypes = defaultFilterTypes,
  } = props
  const choices = providerChoices(props)
  const { t, i18n } = useLingui()
  const memoryUnavailable = useMemoryProvidersUnavailable()
  const memoryNoteId = useId()
  const [search, setSearch] = useState('')
  const [types, setTypes] = useState<string[]>([])
  const matchesType = (categories: readonly string[]) =>
    types.length === 0 || categories.some((category) => types.includes(category))
  const typeLabels: Record<ConnectionFilterType, string> = {
    models: t`Models`,
    search: t`Search`,
    productivity: t`Productivity`,
    memory: t`Memory`,
  }
  const typeOptions = filterTypes.map((id) => ({ id, label: typeLabels[id] }))
  const custom = choices.find(({ definition }) => definition.id === 'custom')
  const query = search.trim().toLowerCase()
  /** Match the visible labels without making case or surrounding spaces significant. */
  const matchesSearch = (label: string) => label.toLowerCase().includes(query)
  const genericOptions =
    capability || memoryOnly
      ? []
      : [
          {
            id: 'mcp',
            description: undefined as string | undefined,
            label: t`MCP server`,
            icon: <Plug className="size-5" />,
            onSelect: onMcp,
          },
          ...(custom
            ? [
                {
                  id: 'custom',
                  description: undefined as string | undefined,
                  label: t`OpenAI-compatible model provider`,
                  icon: <ProviderConnectionIcon provider="custom" />,
                  onSelect: custom.select,
                },
              ]
            : []),
        ].filter((option) => matchesSearch(option.label) && (option.id === 'mcp' || matchesType(['models'])))
  const providers = choices
    .filter(
      ({ definition: provider }) =>
        provider.id !== 'custom' &&
        !memoryOnly &&
        (provider.id !== 'otari' || otariEnabled) &&
        (!capability || provider.capabilities.includes(capability)) &&
        matchesType(provider.capabilities),
    )
    .map(({ definition: provider, select }) => ({
      ...provider,
      select,
      description: provider.capabilities.includes('models')
        ? provider.capabilities.includes('search')
          ? t`Models and search`
          : t`Models`
        : t`Search`,
    }))
    .filter((provider) => matchesSearch(`${provider.name} ${provider.description}`))
  const options = [
    ...providers.map((provider) => ({
      id: `provider:${provider.id}`,
      label: provider.name,
      description: provider.description,
      icon: <ProviderConnectionIcon provider={provider.id} />,
      onSelect: provider.select,
    })),
    ...integrations
      .filter((integration) => {
        const category = integration.provider === 'thunderbolt-pro' ? 'search' : 'productivity'
        return (
          !memoryOnly &&
          matchesType([category]) &&
          matchesSearch(`${integration.name} ${category === 'productivity' ? t`Productivity` : t`Search`}`)
        )
      })
      .map((integration) => ({
        id: `integration:${integration.id}`,
        label: integration.name,
        description: integration.provider === 'thunderbolt-pro' ? t`Search` : t`Productivity`,
        icon: integration.icon,
        onSelect: () => onIntegration?.(integration.id),
      })),
    ...memoryMcpProviders
      .filter(
        (provider) =>
          !capability &&
          filterTypes.includes('memory') &&
          matchesType(['memory']) &&
          matchesSearch(`${provider.name} ${t`Memory`}`),
      )
      .map((provider) => ({
        id: `memory:${provider.id}`,
        label: provider.name,
        description: t`Memory`,
        icon: <MemoryProviderLogo provider={provider.id} className="size-5" />,
        onSelect: () => onMemoryProvider?.(provider.id),
      })),
  ].sort((a, b) => a.label.localeCompare(b.label, i18n.locale, { sensitivity: 'base' }))
  const isBlockedMemory = (id: string) => memoryUnavailable && id.startsWith('memory:')
  const showMemoryNote = options.some((option) => isBlockedMemory(option.id))

  return (
    <div className="flex flex-col gap-4">
      <DetailHeaderToolbar>
        <div className="flex items-center gap-2">
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={t`Search connections…`}
            aria-label={t`Search connections`}
            className="min-w-0 flex-1"
            autoFocus
          />
          {!capability && !memoryOnly && typeOptions.length > 1 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={t`Filter by type`}
                  className={types.length ? 'text-primary' : undefined}
                >
                  <Filter />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>
                  <Trans>Connection type</Trans>
                </DropdownMenuLabel>
                {typeOptions.map((option) => (
                  <DropdownMenuCheckboxItem
                    key={option.id}
                    checked={types.includes(option.id)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) =>
                      setTypes((current) =>
                        checked ? [...current, option.id] : current.filter((id) => id !== option.id),
                      )
                    }
                  >
                    {option.label}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </DetailHeaderToolbar>
      {showMemoryNote && (
        <p id={memoryNoteId} className="text-sm text-muted-foreground">
          {i18n._(memoryProvidersUnavailableMessage)}
        </p>
      )}
      {[genericOptions, options].map(
        (group, index) =>
          group.length > 0 && (
            // Generic choices (any MCP server, any compatible provider) and named providers: two groups.
            <SettingsGroup key={index}>
              {group.map((option) => (
                <Button
                  key={option.id}
                  type="button"
                  variant="ghost"
                  className={cn(
                    'h-auto justify-start gap-3 whitespace-normal rounded-none text-left hover:bg-secondary/50',
                    settingsRowBoxClass,
                  )}
                  onClick={option.onSelect}
                  disabled={isBlockedMemory(option.id)}
                  aria-describedby={isBlockedMemory(option.id) ? memoryNoteId : undefined}
                >
                  <IconTile>
                    <span aria-hidden="true" className="flex size-5 items-center justify-center">
                      {option.icon}
                    </span>
                  </IconTile>
                  <span className={cn('flex-1 text-left', settingsRowTitleClass)}>{option.label}</span>
                  {option.description && (
                    <span className={cn('font-normal', settingsRowDescriptionClass)}>{option.description}</span>
                  )}
                </Button>
              ))}
            </SettingsGroup>
          ),
      )}
      {genericOptions.length + options.length === 0 && (
        <SettingsNoResults role="status">
          <Trans>No connections found.</Trans>
        </SettingsNoResults>
      )}
    </div>
  )
}
