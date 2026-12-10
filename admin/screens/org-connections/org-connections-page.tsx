/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { DetailPanel, DetailPanelSurface } from '@/components/detail-panel'
import { ConnectionsList } from '@/settings/connections/connections-list'
import { NewConnectionPicker } from '@/settings/connections/new-connection-picker'
import type { OrgCreatableProviderType } from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { ListErrorState } from '../../components/list-error-state'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import {
  mcpServerItemId,
  newConnectionItemId,
  newMcpServerItemId,
  newProviderConnectionItemId,
  parseConnectionItemId,
  providerConnectionItemId,
} from './org-connection-ids'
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
    .concat(providers.toggle.error, servers.toggle.error)
    .find(Boolean)

  const renderPanel = (open: OrgConnectionsPanel | null) => {
    if (open?.kind === 'picker') {
      return (
        <DetailPanel title={t`New Connection`} onClose={page.close}>
          <NewConnectionPicker
            definitions={orgProviderDefinitions}
            filterTypes={['models']}
            onProvider={(provider: OrgCreatableProviderType) =>
              page.requestSelect(newProviderConnectionItemId(provider))
            }
            onMcp={() => page.requestSelect(newMcpServerItemId)}
          />
        </DetailPanel>
      )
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
              // The deployment provides it: it can be turned off, never removed.
              removable: connection.origin === 'admin',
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
            emptyDescription={t`Add model providers and MCP servers for every member of your organization.`}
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
          description: i18n._(removeDescription(removing)),
          confirmLabel: t`Remove`,
          onConfirm: remove,
        }}
      />
    </>
  )
}
