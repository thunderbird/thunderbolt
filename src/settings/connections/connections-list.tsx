/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Plug, Plus } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'

import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { MemoryProviderLogo } from '@/components/memory-provider-logo'
import { getMemoryMcpProvider } from '@/memory/providers'
import {
  SettingsListBody,
  SettingsListPane,
  SettingsSelectableRow,
  settingsGroupClass,
} from '@/components/settings/settings-list'
import { StatusIndicator, type StatusState } from '@/components/status-indicator'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { IconTile } from '@/components/settings/icon-tile'
import { PageHeader } from '@/components/ui/page-header'
import { PageSearch } from '@/components/ui/page-search'
import { Switch } from '@/components/ui/switch'
import type { McpServer } from '@/types'
import { serverDisplayName, serverMatchesQuery } from './display'
import type { ConnectionProviderId } from '@/providers/catalog'
import { ProviderConnectionIcon } from './provider-connection-icon'
import { type ProviderDefinition, providerDefinitions } from '@/providers/registry'
import { isConnectionUsable } from '@/providers/credentials'
import type { ProviderConnection } from '@/providers/types'
import { OrganizationBadge } from '@/skills/organization-badge'
import type { Integration } from './types'

/** What a provider row reads: a device connection, or one whose data comes from elsewhere (the org's). */
export type ConnectionsListProvider = Pick<ProviderConnection, 'id' | 'name' | 'enabled' | 'connected'> & {
  provider: ConnectionProviderId
}

/** What a server row reads. */
export type ConnectionsListServer = Pick<McpServer, 'id' | 'name' | 'url' | 'type' | 'enabled'>

/** Shared row shell for both integration and MCP-server rows. */
const ConnectionRow = ({
  contextMenu,
  title,
  leading,
  isActive,
  isDimmed,
  onSelect,
  trailing,
}: {
  contextMenu?: { onEdit?: () => void; onRemove?: () => void }
  title: string
  leading: ReactNode
  isActive: boolean
  /** Mutes the title (disabled integration / disabled server). */
  isDimmed?: boolean
  onSelect: () => void
  trailing: ReactNode
}) => {
  const { t } = useLingui()

  return (
    <SettingsSelectableRow
      contextMenu={contextMenu}
      title={title}
      leading={
        <IconTile>
          <span className="flex size-5 items-center justify-center">{leading}</span>
        </IconTile>
      }
      isSelected={isActive}
      isDimmed={isDimmed}
      onSelect={onSelect}
      ariaLabel={t`Open ${title}`}
      trailing={trailing}
    />
  )
}

const IntegrationRow = ({
  onRemove,
  integration,
  isActive,
  onSelect,
  onToggleEnabled,
  disabled = false,
}: {
  onRemove?: () => void
  integration: Pick<Integration, 'provider' | 'name' | 'icon' | 'isEnabled' | 'isConnected'>
  disabled?: boolean
  isActive: boolean
  onSelect: () => void
  onToggleEnabled: (next: boolean) => void
}) => {
  const { t } = useLingui()
  const integrationName = integration.name

  return (
    <li>
      <ConnectionRow
        contextMenu={{ onEdit: integration.provider !== 'thunderbolt-pro' ? onSelect : undefined, onRemove }}
        title={integration.name}
        leading={integration.icon}
        isActive={isActive}
        isDimmed={!integration.isConnected}
        onSelect={onSelect}
        trailing={
          <Switch
            checked={integration.isEnabled}
            // Enabling only makes sense once the account is connected — the aside
            // holds the connect flow.
            disabled={disabled || !integration.isConnected}
            onCheckedChange={onToggleEnabled}
            aria-label={integration.isEnabled ? t`Disable ${integrationName}` : t`Enable ${integrationName}`}
          />
        }
      />
    </li>
  )
}

const ServerRow = ({
  server,
  status,
  isActive,
  onSelect,
  onToggleEnabled,
  onEdit,
  onDelete,
}: {
  server: ConnectionsListServer
  status: StatusState
  isActive: boolean
  onSelect: () => void
  onToggleEnabled: (next: boolean) => void
  onEdit: () => void
  onDelete: () => void
}) => {
  const { t } = useLingui()
  const title = serverDisplayName(server)
  const isEnabled = server.enabled === 1
  const memoryProvider = getMemoryMcpProvider(server.url)
  return (
    <li>
      <ConnectionRow
        contextMenu={{ onEdit, onRemove: onDelete }}
        title={title}
        leading={
          memoryProvider ? (
            <MemoryProviderLogo provider={memoryProvider.id} className="size-5" />
          ) : (
            <StatusIndicator status={isEnabled ? status : 'neutral'} size="sm" />
          )
        }
        isActive={isActive}
        isDimmed={!isEnabled}
        onSelect={onSelect}
        trailing={
          <span className="flex items-center gap-3">
            {memoryProvider && <StatusIndicator status={isEnabled ? status : 'neutral'} size="sm" />}
            <Switch
              checked={isEnabled}
              onCheckedChange={onToggleEnabled}
              aria-label={isEnabled ? t`Disable ${title}` : t`Enable ${title}`}
            />
          </span>
        }
      />
    </li>
  )
}

/** A server the org manages: always on for the member, with no switch and no menu. */
const OrgServerRow = ({
  server,
  status,
  isActive,
  onSelect,
}: {
  server: ConnectionsListServer
  status: StatusState
  isActive: boolean
  onSelect: () => void
}) => (
  <li>
    <ConnectionRow
      title={serverDisplayName(server)}
      leading={<StatusIndicator status={status} size="sm" />}
      isActive={isActive}
      onSelect={onSelect}
      trailing={<OrganizationBadge />}
    />
  </li>
)

/**
 * Lists integrations and named provider connections, followed by MCP servers.
 * Selection opens details; the create action offers providers and MCP setup.
 */
export const ConnectionsList = ({
  aiProviders,
  areProvidersReady,
  onToggleProvider,
  isProviderTogglePending,
  providerError,
  loadError,
  onSelectProvider,
  onEditProvider,
  onRemoveProvider,
  onRemoveIntegration,
  integrations = [],
  areIntegrationsReady = true,
  servers,
  orgServers = [],
  areOrgServersReady = true,
  areServersReady,
  serverStatus,
  definitions = providerDefinitions,
  emptyDescription,
  activeKey,
  onAdd,
  onSelectIntegration,
  onSelectServer,
  onToggleIntegration,
  onToggleServer,
  onEditServer,
  onDeleteServer,
}: {
  aiProviders: ConnectionsListProvider[]
  areProvidersReady: boolean
  onToggleProvider: (id: string, enabled: boolean) => void
  isProviderTogglePending: boolean
  providerError: string | null
  /** Shown above the rows when a list failed to load, e.g. an error state with a retry. */
  loadError?: ReactNode
  onSelectProvider: (id: string) => void
  onEditProvider: (id: string) => void
  onRemoveProvider: (id: string) => void
  onRemoveIntegration?: (id: string) => void
  integrations?: Integration[]
  /** True once the async sources behind the integrations' enabled state have
   *  resolved — used to remount the rows so their switches render directly in
   *  the loaded position instead of animating off→on. */
  areIntegrationsReady?: boolean
  servers: ConnectionsListServer[]
  /** Servers the org manages, shown read-only with an "Organization" label. Opened like any server. */
  orgServers?: ConnectionsListServer[]
  /** Whether `orgServers` has loaded, so the empty state waits for it. */
  areOrgServersReady?: boolean
  areServersReady: boolean
  /** Live connection state for a server row's status dot. */
  serverStatus: (server: ConnectionsListServer) => StatusState
  /** The providers rows are named after. Defaults to the device's registry. */
  definitions?: readonly ProviderDefinition<string>[]
  /** The empty state's description. Defaults to the member copy; `null` renders none. */
  emptyDescription?: ReactNode
  /** `integration:<id>` / `server:<id>` of the row whose detail panel is open, or null. */
  activeKey: string | null
  onAdd: () => void
  onSelectIntegration?: (id: string) => void
  onSelectServer: (id: string) => void
  onToggleIntegration?: (integration: Integration, next: boolean) => void
  onToggleServer: (id: string, next: boolean) => void
  onEditServer: (id: string) => void
  onDeleteServer: (id: string) => void
}) => {
  const { t, i18n } = useLingui()
  const [search, setSearch] = useState('')
  const query = search.trim()

  const { filteredIntegrations, filteredServers, filteredOrgServers } = useMemo(() => {
    const needle = query.toLowerCase()
    return {
      filteredIntegrations: integrations.filter((i) => !query || i.name.toLowerCase().includes(needle)),
      filteredServers: servers.filter((s) => serverMatchesQuery(s, query)),
      filteredOrgServers: orgServers.filter((s) => serverMatchesQuery(s, query)),
    }
  }, [integrations, servers, orgServers, query])

  const providerName = (id: string) => definitions.find((definition) => definition.id === id)?.name ?? id
  const filteredProviders = aiProviders.filter((provider) =>
    `${provider.name} ${providerName(provider.provider)}`.toLowerCase().includes(query.toLowerCase()),
  )

  const nothingMatches =
    filteredProviders.length === 0 &&
    filteredIntegrations.length === 0 &&
    filteredServers.length === 0 &&
    filteredOrgServers.length === 0
  // An active search keeps the header and search box, so the user can clear it.
  const isEmpty =
    !query &&
    areProvidersReady &&
    areIntegrationsReady &&
    areServersReady &&
    areOrgServersReady &&
    aiProviders.length === 0 &&
    integrations.length === 0 &&
    servers.length === 0 &&
    orgServers.length === 0

  // md:min-w mirrors the skills/agents/models pages: once the detail aside
  // squeezes the list to this floor, the column stops sliding and tucks under
  // the panel via the parent's overflow clip.
  return (
    <SettingsListPane>
      <PageSearch onSearch={setSearch}>
        <PageHeader title={t`Connections`}>
          {!isEmpty && <PageSearch.Button />}
          {!isEmpty && <PageCreateAction label={t`New Connection`} onClick={onAdd} />}
        </PageHeader>

        {!isEmpty && <PageSearch.Input placeholder={t`Search connections`} onSearch={setSearch} />}
      </PageSearch>

      <SettingsListBody>
        {providerError && (
          <p role="alert" className="text-sm text-destructive">
            {providerError}
          </p>
        )}
        {loadError}
        {!nothingMatches && (
          <ul data-slot="settings-group" className={settingsGroupClass}>
            {[
              ...filteredIntegrations.map((integration) => ({
                name: integration.name,
                row: (
                  <IntegrationRow
                    key={`${integration.id}:${areIntegrationsReady}`}
                    integration={integration}
                    onRemove={
                      integration.provider !== 'thunderbolt-pro' && integration.isConnected
                        ? () => onRemoveIntegration?.(integration.id)
                        : undefined
                    }
                    isActive={activeKey === `integration:${integration.id}`}
                    onSelect={() => onSelectIntegration?.(integration.id)}
                    onToggleEnabled={(next) => onToggleIntegration?.(integration, next)}
                  />
                ),
              })),
              ...filteredProviders.map((provider) => {
                const isUsable = isConnectionUsable(provider)
                return {
                  name: provider.name,
                  row: (
                    <li key={`${provider.id}:${areProvidersReady}`}>
                      <ConnectionRow
                        contextMenu={{
                          onEdit: () => onEditProvider(provider.id),
                          onRemove: () => onRemoveProvider(provider.id),
                        }}
                        title={provider.name}
                        leading={<ProviderConnectionIcon provider={provider.provider} />}
                        isActive={activeKey === `provider:${provider.id}`}
                        isDimmed={!isUsable}
                        onSelect={() => onSelectProvider(provider.id)}
                        trailing={
                          <Switch
                            checked={isUsable}
                            onCheckedChange={(next) => onToggleProvider(provider.id, next)}
                            disabled={!areProvidersReady || isProviderTogglePending}
                            aria-label={isUsable ? t`Disable ${provider.name}` : t`Enable ${provider.name}`}
                          />
                        }
                      />
                    </li>
                  ),
                }
              }),
              ...filteredServers.map((server) => ({
                name: serverDisplayName(server),
                row: (
                  <ServerRow
                    key={server.id}
                    server={server}
                    status={serverStatus(server)}
                    isActive={activeKey === `server:${server.id}`}
                    onSelect={() => onSelectServer(server.id)}
                    onToggleEnabled={(next) => onToggleServer(server.id, next)}
                    onEdit={() => onEditServer(server.id)}
                    onDelete={() => onDeleteServer(server.id)}
                  />
                ),
              })),
              ...filteredOrgServers.map((server) => ({
                name: serverDisplayName(server),
                row: (
                  <OrgServerRow
                    key={server.id}
                    server={server}
                    status={serverStatus(server)}
                    isActive={activeKey === `server:${server.id}`}
                    onSelect={() => onSelectServer(server.id)}
                  />
                ),
              })),
            ]
              .sort((a, b) => a.name.localeCompare(b.name, i18n.locale, { sensitivity: 'base' }))
              .map(({ row }) => row)}
          </ul>
        )}

        {isEmpty && (
          <EmptyState
            icon={Plug}
            title={t`No connections yet`}
            description={
              emptyDescription === undefined
                ? t`Connect providers, accounts, or MCP servers to use their models and tools.`
                : emptyDescription
            }
            action={
              <Button size="sm" variant="outline" onClick={onAdd}>
                <Plus />
                <Trans>Add connection</Trans>
              </Button>
            }
          />
        )}

        {nothingMatches && query && (
          <SettingsNoResults>
            <Trans>No matching connections.</Trans>
          </SettingsNoResults>
        )}
      </SettingsListBody>
    </SettingsListPane>
  )
}
