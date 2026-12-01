/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useQuery } from '@tanstack/react-query'
import { DetailPanel } from '@/components/detail-panel'
import type { StatusState } from '@/components/status-indicator'
import { McpServerDetail } from '@/settings/connections/mcp-server-detail'
import { McpServerForm } from '@/settings/connections/mcp-server-form'
import type { OrgMcpServer } from '@shared/org-connections'
import { getAdminErrorMessage } from '../../api/error-messages'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { mcpServerItemId, newConnectionItemId } from './org-connection-ids'
import { mcpTestFailureMessage } from './org-connection-test-copy'
import { useOrgMcpServerForm } from './use-org-mcp-server-form'

/** How members reach a server, by its key: its last 4, only that one is set when it is short, or none. */
const KeyNotice = ({ credential }: { credential: OrgMcpServer['credential'] }) => {
  if (!credential.set) {
    return <Trans>No key. Members connect to this server directly.</Trans>
  }
  if (credential.last4 === null) {
    return <Trans>Key set. Members reach this server through Thunderbolt.</Trans>
  }
  return <Trans>Key ending in ••••{credential.last4}. Members reach this server through Thunderbolt.</Trans>
}

/** A saved server: its status and tools from a test the server runs with the stored key. */
const OrgMcpServerView = ({ page, server }: { page: ResourcePageState; server: OrgMcpServer }) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const itemId = mcpServerItemId(server.id)
  const test = useQuery({
    queryKey: adminQueryKeys.orgMcpServers.test(server.id, server.updatedAt),
    queryFn: () => api.orgMcpServers.test({ type: server.type, url: server.url, serverId: server.id }),
    enabled: server.enabled,
    gcTime: 0,
    // One test per saved version: a window focus mustn't dial the server again, and a failure isn't
    // retried behind the admin's back; Retry is the panel's button. Reopening the panel tests again.
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const failure = test.data && !test.data.ok ? mcpTestFailureMessage(i18n, test.data.reason) : null
  const requestError = test.error ? i18n._(getAdminErrorMessage(test.error)) : null
  const message = failure ?? requestError
  const status: StatusState = test.isFetching ? 'connecting' : test.data?.ok ? 'connected' : 'disconnected'

  return (
    <McpServerDetail
      server={{ id: server.id, name: server.name, url: server.url, type: server.type, enabled: server.enabled ? 1 : 0 }}
      status={status}
      connectionError={!test.isFetching && message ? new Error(message) : null}
      actionError={null}
      oauthState={null}
      tools={test.data?.ok ? test.data.tools : []}
      isRetrying={test.isFetching}
      onRetry={() => void test.refetch()}
      onEdit={() => page.edit(itemId)}
      onDelete={() => page.patch({ removeId: itemId })}
      onClose={page.close}
      notice={<KeyNotice credential={server.credential} />}
    />
  )
}

/** The form that adds a server, or edits one. */
const OrgMcpServerFormPanel = ({ page, server }: { page: ResourcePageState; server?: OrgMcpServer }) => {
  const { t } = useLingui()
  const controller = useOrgMcpServerForm({
    server,
    onSaved: (id) => page.select(mcpServerItemId(id)),
    onDirty: () => page.patch({ dirty: true }),
  })
  return (
    <DetailPanel title={server ? t`Edit MCP Server` : t`Add MCP Server`} onClose={page.close}>
      <McpServerForm
        form={controller.form}
        allowJsonImport={false}
        urlHint={<Trans>An HTTPS URL. With a key, members reach it only through Thunderbolt.</Trans>}
        transportHint={controller.transportHint}
        hideTokenField={controller.hideTokenField}
        errorPanel={controller.errorPanel}
        urlValidation={controller.gates.urlValidation}
        isUrlReady={controller.gates.isUrlReady}
        isSaveReady={controller.gates.isSaveReady}
        isEditProbeWaived={controller.gates.isEditProbeWaived}
        isSavePending={controller.isSavePending}
        onCancel={server ? page.cancelEdit : page.close}
        onBack={server ? undefined : () => page.requestSelect(newConnectionItemId)}
        onAddServer={controller.submit}
        onUpdateServer={controller.submit}
        onUrlKeyDown={controller.onUrlKeyDown}
      />
    </DetailPanel>
  )
}

/** An MCP server's panel: the view, or the form that edits it; with no server, the form that adds one. */
export const OrgMcpServerPanel = ({ page, server }: { page: ResourcePageState; server?: OrgMcpServer }) =>
  server && !page.isEditing ? (
    <OrgMcpServerView page={page} server={server} />
  ) : (
    <OrgMcpServerFormPanel page={page} server={server} />
  )
