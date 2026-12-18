/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import type { MessageDescriptor } from '@lingui/core'
import { Trans, useLingui } from '@lingui/react/macro'
import { DetailPanel, DetailPanelSurface, DetailSectionTitle } from '@/components/detail-panel'
import { Button } from '@/components/ui/button'
import { ConnectionsList } from '@/settings/connections/connections-list'
import { NewConnectionPicker } from '@/settings/connections/new-connection-picker'
import type { OrgAdminCreatableProviderType, OrgConnectionStopFeature } from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { ListErrorState } from '../../components/list-error-state'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import {
  addBackItemId,
  mcpServerItemId,
  newConnectionItemId,
  newMcpServerItemId,
  newProviderConnectionItemId,
  parseConnectionItemId,
  providerConnectionItemId,
} from './org-connection-ids'
import { OrgAddBackPanel } from './org-add-back-panel'
import { OrgMcpServerPanel } from './org-mcp-server-panel'
import { OrgProviderConnectionPanel } from './org-provider-connection-panel'
import { orgProviderDefinitions } from './org-provider-definitions'
import {
  type OrgConnectionsPanel,
  type RemovingRow,
  useOrgConnectionsPageState,
} from './use-org-connections-page-state'

const removeCopy = {
  keylessRefresh: msg`Members lose it on their next refresh.`,
  keyedRefresh: msg`Members lose it on their next refresh, and its key is deleted.`,
  keyedAtOnce: msg`Members can't use it from their next request, and its key is deleted.`,
}

const stopFeatureCopy: Record<OrgConnectionStopFeature, MessageDescriptor> = {
  hostedAgent: msg`The hosted agent stops.`,
  voice: msg`Voice stops.`,
  webSearch: msg`Web search stops.`,
}

/** What removing a row does for members: an MCP server with a key stops at once, at the proxy. */
const removeDescription = (removing: RemovingRow | null) => {
  if (!removing?.hasKey) {
    return removeCopy.keylessRefresh
  }
  return removing.kind === 'mcp' ? removeCopy.keyedAtOnce : removeCopy.keyedRefresh
}

/** The list's key for the open row, which it names `provider:<id>` and `server:<id>`. */
const activeListKey = (selectedId: string | null, isEditing: boolean) => {
  const item = selectedId && !isEditing ? parseConnectionItemId(selectedId) : null
  if (item?.kind === 'provider') {
    return `provider:${item.id}`
  }
  return item?.kind === 'mcp' ? `server:${item.id}` : null
}

/**
 * The org's provider connections and MCP servers, on the shared Connections list. Members use them
 * without seeing a key; here an admin adds, tests, edits, turns off and removes them.
 */
export const OrgConnectionsPage = () => {
  const { i18n, t } = useLingui()
  const { page, providers, servers, serverStatus, panel, removing, remove } = useOrgConnectionsPageState()
  // A list that failed with nothing loaded gets the error state; any other failure stays one inline line.
  const unloaded = [providers.list, servers.list].filter((list) => list.error && !list.data)
  const inlineError = [providers.list, servers.list]
    .filter((list) => !unloaded.includes(list))
    .map((list) => list.error)
    .concat(unloaded.length > 0 ? null : providers.removed.error, providers.toggle.error, servers.toggle.error)
    .find(Boolean)

  const renderPanel = (open: OrgConnectionsPanel | null) => {
    if (open?.kind === 'picker') {
      return (
        <DetailPanel title={t`New Connection`} onClose={page.close}>
          <NewConnectionPicker
            definitions={orgProviderDefinitions}
            filterTypes={['models']}
            onProvider={(provider: OrgAdminCreatableProviderType) =>
              page.requestSelect(newProviderConnectionItemId(provider))
            }
            onMcp={() => page.requestSelect(newMcpServerItemId)}
          />
          {providers.removedItems.length > 0 && (
            <div className="mt-4 flex flex-col gap-2">
              <DetailSectionTitle>
                <Trans>Add back</Trans>
              </DetailSectionTitle>
              {providers.removedItems.map(({ id, name }) => (
                <Button
                  key={id}
                  variant="outline"
                  className="justify-start"
                  onClick={() => page.requestSelect(addBackItemId(id))}
                >
                  <Trans>Add back {name}</Trans>
                </Button>
              ))}
            </div>
          )}
        </DetailPanel>
      )
    }
    if (open?.kind === 'add-back') {
      return <OrgAddBackPanel key={open.removed.id} page={page} removed={open.removed} />
    }
    if (open?.kind === 'new-mcp') {
      return <OrgMcpServerPanel page={page} />
    }
    if (open?.kind === 'mcp') {
      return <OrgMcpServerPanel key={`${open.server.id}:${page.isEditing}`} page={page} server={open.server} />
    }
    if (open?.kind === 'provider') {
      return (
        <OrgProviderConnectionPanel
          // The view remounts with each saved version, so a test result never outlives the row it
          // described; a form keeps its draft through a refetch.
          key={`${page.selectedId}:${page.isEditing ? 'edit' : (open.connection?.updatedAt ?? 'new')}`}
          page={page}
          definition={open.definition}
          connection={open.connection}
        />
      )
    }
    return null
  }
  const panelContent = renderPanel(panel)

  return (
    <>
      <div className="relative flex h-full">
        <div className="min-w-0 flex-1 overflow-hidden">
          <ConnectionsList
            aiProviders={providers.items.map((connection) => ({
              id: connection.id,
              name: connection.name,
              provider: connection.provider,
              // The list compares `enabled === 1`, as the device rows store it.
              enabled: connection.enabled ? 1 : 0,
              // No device session: a row dims only when it is off.
              connected: true,
            }))}
            areProvidersReady={providers.list.isSuccess}
            onToggleProvider={(id, enabled) => providers.toggle.mutate({ id, enabled })}
            isProviderTogglePending={providers.toggle.isPending}
            providerError={inlineError ? i18n._(getAdminErrorMessage(inlineError)) : null}
            loadError={
              unloaded.length > 0 && (
                <ListErrorState
                  error={unloaded[0].error}
                  onRetry={() => unloaded.forEach((list) => void list.refetch())}
                />
              )
            }
            onSelectProvider={(id) => page.requestSelect(providerConnectionItemId(id))}
            onEditProvider={(id) => page.edit(providerConnectionItemId(id))}
            onRemoveProvider={(id) => page.patch({ removeId: providerConnectionItemId(id) })}
            servers={servers.items.map((server) => ({
              id: server.id,
              name: server.name,
              url: server.url,
              type: server.type,
              enabled: server.enabled ? 1 : 0,
            }))}
            areServersReady={servers.list.isSuccess}
            serverStatus={(server) => serverStatus(server.id)}
            definitions={orgProviderDefinitions}
            emptyDescription={null}
            activeKey={activeListKey(page.selectedId, page.isEditing)}
            onAdd={() => page.requestSelect(newConnectionItemId)}
            onSelectServer={(id) => page.requestSelect(mcpServerItemId(id))}
            onToggleServer={(id, enabled) => servers.toggle.mutate({ id, enabled })}
            onEditServer={(id) => page.edit(mcpServerItemId(id))}
            onDeleteServer={(id) => page.patch({ removeId: mcpServerItemId(id) })}
          />
        </div>
        <DetailPanelSurface open={panelContent !== null} onClose={page.close}>
          {panelContent}
        </DetailPanelSurface>
      </div>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removing ? t`Remove ${removing.name}?` : t`Remove this connection?`,
          description: (
            <>
              {i18n._(removeDescription(removing))}
              {removing?.stops && Object.values(removing.stops).some((stopped) => stopped.length > 0) && (
                <span role="list" className="mt-2 block list-disc pl-5">
                  {removing.stops.features.map((feature) => (
                    <span key={feature} role="listitem" className="list-item">
                      {i18n._(stopFeatureCopy[feature])}
                    </span>
                  ))}
                  {removing.stops.models.map((model) => (
                    <span key={model} role="listitem" className="list-item">
                      {t`${model} stops working.`}
                    </span>
                  ))}
                  {removing.stops.agents.map((agent) => (
                    <span key={`agent:${agent}`} role="listitem" className="list-item">
                      {t`${agent} stops working.`}
                    </span>
                  ))}
                </span>
              )}
            </>
          ),
          confirmLabel: t`Remove`,
          onConfirm: remove,
        }}
      />
    </>
  )
}
