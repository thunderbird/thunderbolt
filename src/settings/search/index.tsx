/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useCreateItem } from '@/components/create-item/context'
import { Trans, useLingui } from '@lingui/react/macro'
import { Link } from 'react-router'
import { useState, type ReactNode } from 'react'
import { Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { PageSearch } from '@/components/ui/page-search'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { DetailPanel } from '@/components/detail-panel'
import { DetailParentScope } from '@/components/detail-presentation'
import { SettingsDrillIn } from '@/components/settings/settings-drill-in'
import {
  SettingRow,
  SettingsGroup,
  SettingsListBody,
  SettingsListPane,
  SettingsSection,
  SettingsSections,
  SettingsSelectableRow,
  settingsGroupClass,
  settingsListBodyRowsClass,
} from '@/components/settings/settings-list'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { NewConnectionPicker } from '@/settings/connections/new-connection-picker'
import { ProviderConnectionForm } from '@/settings/connections/provider-connection-form'
import { getProviderDefinition, providerDefinitions } from '@/providers/registry'
import { useProviderAuthorization } from '@/providers/use-provider-authorization'
import { PageHeader } from '@/components/ui/page-header'
import { PrivateBadge } from '@/components/ui/private-badge'
import { Radio } from '@/components/ui/radio'
import { Switch } from '@/components/ui/switch'
import { canSupplySearch } from '@/integrations/standalone-search/eligibility'
import { isSearchProvider } from '@/integrations/standalone-search/providers'
import { ModelProviderIconTile } from '@/settings/models/model-presentation'
import { SearchProviderIconTile } from './search-provider-icon-tile'
import { SearchConnectionDetail } from './search-connection-detail'
import { ProviderConnectionIcon } from '@/settings/connections/provider-connection-icon'
import { useSearchSettingsState } from './use-search-settings-state'

const SearchSettingsPage = () => {
  const { t } = useLingui()
  const { openCreateItem } = useCreateItem()
  const page = useSearchSettingsState()
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const filteredConnections = page.connections.filter((connection) =>
    `${connection.name} ${getProviderDefinition(connection.provider).name}`.toLowerCase().includes(query),
  )
  const showCloud = page.cloudVisible && 'thunderbolt'.includes(query)
  const authorization = useProviderAuthorization({ resumeReturn: false, onConnected: (id) => page.setPanel(id) })
  const adding = providerDefinitions.find(
    (provider) => page.panel === `add:${provider.id}` && (provider.id !== 'otari' || page.otariEnabled),
  )
  const active = page.configuredConnections.find(({ id }) => id === page.panel)
  const close = () => {
    authorization.cancel()
    page.setPanel(null)
  }
  const selectPanel = (panel: string) => {
    authorization.cancel()
    page.setPanel(panel)
  }
  const openConnectionAction = (id: string, action: 'edit' | 'remove') => {
    close()
    openCreateItem({ kind: 'connection', connectionId: id, action })
  }
  const renderPanel = () => {
    if (page.panel === 'new') {
      return (
        <DetailPanel title={t`New Search Connection`} onClose={close}>
          <NewConnectionPicker
            otariEnabled={page.otariEnabled}
            capability="search"
            onProvider={(id) => selectPanel(`add:${id}`)}
          />
          <Link
            to="/settings/connections"
            className="self-start text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            <Trans>Manage all connections</Trans>
          </Link>
        </DetailPanel>
      )
    }
    if (adding) {
      return (
        <DetailParentScope label={t`New Search Connection`} onBack={() => selectPanel('new')}>
          <DetailPanel title={adding.name} icon={<ProviderConnectionIcon provider={adding.id} />} onClose={close}>
            <ProviderConnectionForm
              key={adding.id}
              provider={adding.id}
              authorization={authorization}
              existingOAuth={page.configuredConnections.find(
                (connection) => connection.provider === adding.id && connection.authMethod === 'oauth',
              )}
              onSaved={(id) => page.setPanel(id)}
              onCancel={close}
              onBack={() => selectPanel('new')}
            />
          </DetailPanel>
        </DetailParentScope>
      )
    }
    if (active || page.panel === 'cloud') {
      return (
        <SearchConnectionDetail
          connection={active}
          searchAvailable={Boolean(active && page.connections.some(({ id }) => id === active.id))}
          onClose={close}
        />
      )
    }
    return null
  }

  return (
    <div className="relative flex h-full">
      <SettingsDrillIn backLabel={t`Search`} detail={renderPanel()}>
        <div className="min-w-0 flex-1 overflow-hidden">
          <SettingsListPane className="md:pb-12">
            <PageSearch onSearch={setSearch} defaultValue={search}>
              <PageHeader title={t`Search`}>
                <PageSearch.Button />
                <PageCreateAction label={t`New Search Connection`} onClick={() => selectPanel('new')} />
              </PageHeader>
              <PageSearch.Input placeholder={t`Search connections`} onSearch={setSearch} />
            </PageSearch>
            <SettingsListBody className={settingsListBodyRowsClass}>
              {page.ready && !query && page.connections.length === 0 && !page.cloudVisible && (
                <EmptyState
                  icon={Search}
                  title={t`No search connections available`}
                  description={t`Connect a search provider to let your agents search the web.`}
                  action={
                    <Button onClick={() => selectPanel('new')}>
                      <Trans>Add connection</Trans>
                    </Button>
                  }
                />
              )}
              {(filteredConnections.length > 0 || showCloud) && (
                <SettingsSections>
                  {!query && (
                    <SettingsGroup>
                      <SettingRow
                        label={<label htmlFor="web-search-enabled">{t`Web search`}</label>}
                        description={t`Let agents search the web for current information.`}
                      >
                        <Switch
                          id="web-search-enabled"
                          checked={page.isEnabled}
                          disabled={page.loading || (!page.isEnabled && !page.canEnable)}
                          onCheckedChange={page.setEnabled}
                        />
                      </SettingRow>
                    </SettingsGroup>
                  )}
                  <SettingsSection title={<span id="search-provider-heading">{t`Provider`}</span>}>
                    <div
                      role="radiogroup"
                      aria-labelledby="search-provider-heading"
                      data-slot="settings-group"
                      className={settingsGroupClass}
                    >
                      {filteredConnections.map((connection) => (
                        <SettingsSelectableRow
                          key={connection.id}
                          contextMenu={{
                            onEdit: () => openConnectionAction(connection.id, 'edit'),
                            onRemove: () => openConnectionAction(connection.id, 'remove'),
                          }}
                          title={
                            <span className="flex items-center gap-2">
                              <span className="truncate">{connection.name}</span>
                              {connection.provider === 'tinfoil' && <PrivateBadge />}
                            </span>
                          }
                          subtitle={
                            canSupplySearch(connection) ? undefined : t`Connect or enable this connection to use search`
                          }
                          ariaLabel={t`Open ${connection.name}`}
                          isSelected={page.panel === connection.id}
                          isDimmed={!page.isEnabled}
                          onSelect={() => selectPanel(connection.id)}
                          leading={
                            isSearchProvider(connection.provider) ? (
                              <SearchProviderIconTile provider={connection.provider} />
                            ) : (
                              <ModelProviderIconTile model={{ provider: connection.provider, isSystem: 0 }} />
                            )
                          }
                          trailing={
                            <RadioLane>
                              <Radio
                                name="search-provider"
                                value={connection.id}
                                checked={page.selectedId === connection.id}
                                disabled={page.loading}
                                onChange={() => page.select(connection.id)}
                                aria-label={t`Use ${connection.name}`}
                              />
                            </RadioLane>
                          }
                        />
                      ))}
                      {showCloud && (
                        <SettingsSelectableRow
                          contextMenu={{}}
                          title="Thunderbolt"
                          ariaLabel={t`Open Thunderbolt`}
                          isSelected={page.panel === 'cloud'}
                          isDimmed={!page.isEnabled}
                          onSelect={() => selectPanel('cloud')}
                          leading={<ModelProviderIconTile model={{ provider: 'thunderbolt', isSystem: 1 }} />}
                          trailing={
                            <RadioLane>
                              <Radio
                                name="search-provider"
                                value="cloud"
                                checked={page.selectedId === 'cloud'}
                                disabled={page.loading}
                                onChange={() => page.select('cloud')}
                                aria-label={t`Use Thunderbolt`}
                              />
                            </RadioLane>
                          }
                        />
                      )}
                    </div>
                  </SettingsSection>
                </SettingsSections>
              )}
              {query && filteredConnections.length === 0 && !showCloud && (
                <SettingsNoResults>
                  <Trans>No matching connections.</Trans>
                </SettingsNoResults>
              )}
            </SettingsListBody>
          </SettingsListPane>
        </div>
      </SettingsDrillIn>
    </div>
  )
}
/**
 * The trailing lane of a provider row as one click target for its radio: the full row height and the
 * space up to the row's edge, so choosing a provider doesn't take a hit on a 16px dot.
 */
const RadioLane = ({ children }: { children: ReactNode }) => (
  <label className="-mr-5 flex cursor-pointer items-center self-stretch pr-5 pl-4 has-[:disabled]:cursor-default">
    {children}
  </label>
)

export default SearchSettingsPage
