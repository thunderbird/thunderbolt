/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useProviderVisibility } from '@/providers/use-provider-visibility'
import { Trans, useLingui } from '@lingui/react/macro'
import { useMemo, useReducer } from 'react'
import { Navigate, useLocation } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { createMcpServer, getRemoteMcpServers, enableMcpServerIfCurrent } from '@/dal/mcp-servers'
import { memoryMcpProviders } from '@/memory/providers'
import { sameMemoryAddress } from '@/memory/selection'
import { MemoryProviderLogo } from '@/components/memory-provider-logo'
import { MemoryProviderForm } from '@/settings/memory-connections/memory-provider-form'
import { useAsyncAttempt } from '@/hooks/use-async-attempt'
import { useAuthAttempt } from '@/hooks/use-auth-attempt'
import { getIdentitySignal } from '@/lib/identity-lifetime'

import { irohClientNodeId } from '@/acp/iroh/iroh-transport'
import { DetailPanel, DetailPanelSurface } from '@/components/detail-panel'
import { DetailParentScope } from '@/components/detail-presentation'
import { SettingsDrillIn } from '@/components/settings/settings-drill-in'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { useAppNodeId } from '@/components/settings/iroh-pairing-panel'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { useDatabase, useHttpClient } from '@/contexts'
import { useAddServerForm } from '@/hooks/use-add-server-form'
import { toTransportType } from '@/hooks/use-mcp-sync'
import { useMcpServerOAuth, type OAuthCardState } from '@/hooks/use-mcp-server-oauth'
import { getAuthToken } from '@/lib/auth-token'
import { deriveOAuthCardDecision } from '@/lib/mcp-auth/auth-decision'
import { getMcpSearchProvider } from '@/providers/mcp-search-auth'
import { getMcpOAuthState } from '@/lib/mcp-auth/mcp-oauth-state'
import { getOAuthState } from '@/lib/oauth-state'
import { classifyMcpServerAuth } from '@/lib/mcp-auth/web-oauth-flow'
import type { completeMcpOAuthFlow, startMcpOAuthFlow } from '@/lib/mcp-auth/web-oauth-flow'
import { selfEnrollIrohNodeId } from '@/lib/iroh-enrollment'
import { probeMcpServerTools } from '@/lib/mcp-connection-test'
import { googleNeedsReauth, googleProductErrors, isNeedsReauthError } from './reauth'
import { useMCP } from '@/lib/mcp-provider'
import { createProxyFetch } from '@/lib/proxy-fetch'
import type { StatusState } from '@/components/status-indicator'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import type { McpServer } from '@/types'
import { useAiProviderConnections } from './use-ai-provider-connections'
import { getProviderAuthorizationReturn, useProviderAuthorization } from '@/providers/use-provider-authorization'
import { getProviderDefinition } from '@/providers/registry'
import { ProviderConnectionDetail } from './provider-connection-detail'
import { ProviderConnectionForm } from './provider-connection-form'
import { NewConnectionPicker } from './new-connection-picker'
import { ConnectionsList, type ConnectionsListServer } from './connections-list'
import { IntegrationDetail } from './integration-detail'
import { providerDisplayName } from './display'
import { mcpConnectionErrorMessage } from './mcp-connection-error-copy'
import { getIntegrationOAuthErrorMessage } from '@/lib/integration-oauth-client'
import { McpServerDetail } from './mcp-server-detail'
import { McpServerForm } from './mcp-server-form'
import { getConnectionsOAuthCallback } from './oauth-callback'
import {
  connectionsPageReducer,
  createConnectionsPageState,
  type ConnectionSelection,
  type ConnectionsPageState,
} from './page-state'
import { useConnectionsOAuthCallback } from './use-connections-oauth-callback'
import { useIntegrationsController } from './use-integrations-controller'
import { useMcpServersData } from './use-mcp-servers-data'
import { useMcpServerFormController } from './use-mcp-server-form-controller'
import { useOrgMcpServers } from './use-org-mcp-servers'

/** Reads the integration provider associated with the pending OAuth handshake. */
const getPendingIntegrationProvider = () => getOAuthState().provider

/**
 * Test-only DI seams. The add-form Test Connection probe and OAuth flow
 * primitives are module imports in production; tests override them to exercise
 * the classification + Add & Authorize wiring without real network calls.
 */
export type ConnectionsPageDeps = {
  probeMcpServerTools?: typeof probeMcpServerTools
  classifyMcpServerAuth?: typeof classifyMcpServerAuth
  startMcpOAuthFlow?: typeof startMcpOAuthFlow
  completeMcpOAuthFlow?: typeof completeMcpOAuthFlow
  /** Test/DI override for reading this app's iroh NodeId (the pairing identity).
   *  Production omits and lazy-loads the wasm client only when an iroh target is
   *  entered, keeping the wasm chunk off the entry bundle. */
  loadAppNodeId?: () => Promise<string>
  /** Test/DI override for app NodeId self-enrollment, fired when an iroh bridge is added.
   *  Production omits and binds the authenticated client. */
  enrollIroh?: () => Promise<void>
}

/** Which connection the flow opens on; with none of these it opens on the new-connection picker. */
type ConnectionFlowTarget = {
  connectionId?: string
  mcpServerId?: string
  /** Limit the picker to memory providers. */
  memoryOnly?: boolean
  initialAction?: 'edit' | 'remove'
}

type ConnectionSurfaceProps = ConnectionFlowTarget &
  (
    | { presentation?: 'panel'; open: boolean; onClose: () => void; onCloseComplete: () => void }
    /** Drawn as an item page inside another Settings section's `SettingsDrillIn`. */
    | { presentation: 'page'; onClose: () => void }
  )

/** Opens the same connection flow over the current route. */
export const CreateConnectionPanel = (surface: ConnectionSurfaceProps) => <ConnectionsPage surface={surface} />

/** The connection flow as an item page of another Settings section (Memory's providers); `onClose` drills back up. */
export const ConnectionFlowPage = (props: ConnectionFlowTarget & { onClose: () => void }) => (
  <ConnectionsPage surface={{ ...props, presentation: 'page' }} />
)

const ConnectionsPage = ({
  deps = {},
  surface,
}: { deps?: ConnectionsPageDeps; surface?: ConnectionSurfaceProps } = {}) => {
  const { i18n, t } = useLingui()
  const probeTools = deps.probeMcpServerTools ?? probeMcpServerTools
  const classifyAuth = deps.classifyMcpServerAuth ?? classifyMcpServerAuth
  const db = useDatabase()
  const httpClient = useHttpClient()
  const runEnroll = deps.enrollIroh ?? (() => selfEnrollIrohNodeId(httpClient, deps.loadAppNodeId ?? irohClientNodeId))
  const cloudUrl = useLocalSettingsStore((s) => s.cloudUrl)
  // Read provider connection state read-only for status display. Sync ownership
  // lives in the single global useMcpSync() in AppContent — running it here too
  // would re-run the reconciliation effect and double-register servers.
  const { servers: mcpServers, reconnectServer, updateServer } = useMCP()
  const memoryConnectionAttempt = useAsyncAttempt()
  const memoryEnableAttempt = useAuthAttempt()
  const location = useLocation()

  const initialCallback = getConnectionsOAuthCallback(location.state)
  const [state, dispatch] = useReducer(
    connectionsPageReducer,
    initialCallback.kind === 'integration',
    (processing): ConnectionsPageState => {
      const initialState = createConnectionsPageState(processing)
      const providerReturn = getProviderAuthorizationReturn()
      if (providerReturn) {
        return { ...initialState, selected: { kind: 'add-provider', id: providerReturn.attempt.provider } }
      }
      const mcpProvider = getMcpSearchProvider(getMcpOAuthState().serverId)
      if (initialCallback.kind === 'mcp' && mcpProvider) {
        return { ...initialState, selected: { kind: 'add-provider', id: mcpProvider } }
      }
      const callbackServerId = initialCallback.kind === 'mcp' ? getMcpOAuthState().serverId : null
      if (callbackServerId || surface?.mcpServerId) {
        return { ...initialState, selected: { kind: 'server', id: callbackServerId ?? surface!.mcpServerId! } }
      }
      if (surface?.connectionId) {
        return {
          ...initialState,
          selected: { kind: 'provider', id: surface.connectionId, action: surface.initialAction },
        }
      }
      if (typeof location.state?.providerConnectionId === 'string') {
        return {
          ...initialState,
          selected: { kind: 'provider', id: location.state.providerConnectionId },
        }
      }
      if (surface || location.state?.addConnection === true) {
        return { ...initialState, selected: { kind: 'new', id: '' }, shouldClearNavigationState: !surface }
      }
      return initialState
    },
  )
  const {
    selected,
    mode,
    jsonText,
    importError,
    addError,
    updateError,
    pendingDelete,
    retryingServerId,
    integrationError,
    serverError,
    isProcessingCallback,
    shouldClearNavigationState,
  } = state

  // OAuth discovery/exchange share the transport's platform/toggle-aware fetch;
  // hosted requests use `/v1/proxy` and its SSRF checks.
  const buildOAuthFetch = () =>
    createProxyFetch({
      cloudUrl,
      getProxyAuthToken: getAuthToken,
    })

  const {
    cardStateFor,
    dialogError,
    clearDialogError,
    cancelAuthorization,
    isAddAuthorizePending,
    startAuthorize,
    startAddAndAuthorize,
    processCallback,
  } = useMcpServerOAuth({
    db,
    buildOAuthFetch,
    reconnectServer,
    clearNavState: () => dispatch({ type: 'NAVIGATION_STATE_CONSUMED' }),
    startMcpOAuthFlow: deps.startMcpOAuthFlow,
    completeMcpOAuthFlow: deps.completeMcpOAuthFlow,
  })

  const form = useAddServerForm({
    cloudUrl,
    deps: { probeMcpServerTools: probeTools, classifyMcpServerAuth: classifyAuth, buildOAuthFetch },
    onClearDialogError: clearDialogError,
  })

  const { isIroh } = form
  // Load this app's iroh NodeId only while an iroh target is entered — keeps the
  // wasm chunk lazy and off the entry bundle (and the http/sse flow).
  const appNodeId = useAppNodeId(isIroh, deps.loadAppNodeId)

  // The add/edit form surfaces at most one error: the first non-null source
  // wins. The title is derived from the error itself — not the current mode —
  // so a message is always labeled by its own context (switching modes clears
  // the other sources, see `changeMode`).
  const formErrorSources = [
    { title: t`Import failed`, body: importError },
    { title: t`Add failed`, body: addError },
    { title: t`Save failed`, body: updateError },
    { title: t`Authorization error`, body: dialogError },
  ]
  const formError =
    formErrorSources.find((source): source is { title: string; body: string } => source.body != null) ?? null

  const { servers, areServersReady, credentialsById, serverTools } = useMcpServersData(db, mcpServers)
  const { servers: orgServers, isReady: areOrgServersReady } = useOrgMcpServers()
  const isOrgServer = (serverId: string) => orgServers.some((server) => server.id === serverId)
  const isProxiedOrgServer = (serverId: string) =>
    orgServers.some((server) => server.id === serverId && server.viaProxy)

  const { otariEnabled, isProviderVisible } = useProviderVisibility()
  // A provider panel for a connection this device isn't signed in to shows the reconnect form.
  const providerConnections = useAiProviderConnections({
    onReconnect: (id) => selectConnection({ kind: 'provider', id }),
  })
  const aiProviders = providerConnections.providers
  const providerSaved = (id: string) => dispatch({ type: 'PROVIDER_SAVED', id })
  const authorization = useProviderAuthorization({ onConnected: providerSaved })

  const googleErrors = useMemo(() => googleProductErrors(mcpServers), [mcpServers])
  const integrationsController = useIntegrationsController({
    db,
    dispatch,
    serverTools,
    googleNeedsReauth: googleNeedsReauth(mcpServers),
    googleProductErrors: googleErrors,
  })

  const formController = useMcpServerFormController({
    db,
    form,
    servers,
    credentialsById,
    jsonText,
    dispatch,
    clearDialogError,
    startAddAndAuthorize,
    updateLiveServer: updateServer,
    enrollIroh: runEnroll,
  })

  /** The live provider connection for a stored server row, when one exists. */
  const connectionFor = (serverId: string) => mcpServers.find((s) => s.id === serverId)

  const getConnectionStatus = (server: ConnectionsListServer): 'connected' | 'connecting' | 'disconnected' => {
    if (server.enabled !== 1) {
      return 'disconnected'
    }
    const mcpServer = connectionFor(server.id)
    if (mcpServer) {
      return mcpServer.isConnected ? 'connected' : mcpServer.error ? 'disconnected' : 'connecting'
    }
    return 'connecting'
  }

  const handleRetryConnection = async (serverId: string) => {
    dispatch({ type: 'RETRY_STARTED', serverId })
    try {
      await reconnectServer(serverId)
    } catch (error) {
      console.error('Failed to reconnect MCP server:', error)
      // Scoped to the server so the failure surfaces in the detail panel where
      // the Retry button lives (on mobile the panel covers the list entirely).
      dispatch({
        type: 'SERVER_FAILED',
        serverId,
        error: error instanceof Error ? error.message : t`Failed to reconnect MCP server`,
      })
    } finally {
      dispatch({ type: 'RETRY_SETTLED' })
    }
  }

  const handleEnableConnection = async (server: McpServer) => {
    const attempt = memoryEnableAttempt.begin()
    if (!attempt) {
      return false
    }
    const signal = AbortSignal.any([attempt.signal, getIdentitySignal()])
    dispatch({ type: 'RETRY_STARTED', serverId: server.id })
    try {
      const enabled = await enableMcpServerIfCurrent(db, server.id, server.url, signal)
      if (!enabled) {
        throw new Error(t`This connection changed. Please open it again.`)
      }
      signal.throwIfAborted()
      await updateServer({
        id: enabled.id,
        name: enabled.name ?? '',
        url: enabled.url ?? '',
        type: toTransportType(enabled.type),
        enabled: true,
      })
      return attempt.isCurrent() && !signal.aborted
    } catch (error) {
      if (attempt.isCurrent() && !signal.aborted) {
        dispatch({
          type: 'SERVER_FAILED',
          serverId: server.id,
          error: error instanceof Error ? error.message : t`Failed to update MCP server`,
        })
      }
      return false
    } finally {
      if (attempt.isCurrent()) {
        dispatch({ type: 'RETRY_SETTLED' })
      }
      attempt.finish()
    }
  }

  /**
   * Resolves the visible OAuth state for a server: an explicit transient state
   * (authorizing/error/needs-auth) wins; otherwise it's derived by credential
   * precedence (`deriveOAuthCardDecision`) — `authorized` for a connected OAuth
   * server, `needs-auth` for an oauth/no-cred 401 or a failed refresh, and `null`
   * (generic connection error) for a rejected bearer token.
   */
  const getOAuthCardState = (server: ConnectionsListServer): OAuthCardState | { phase: 'authorized' } | null => {
    // The org holds an org server's key, so a 401 is a connection error with Retry, never an Authorize.
    if (isOrgServer(server.id)) {
      return null
    }
    const explicit = cardStateFor(server.id)
    if (explicit) {
      return explicit
    }
    const conn = connectionFor(server.id)
    const decision = deriveOAuthCardDecision({
      isConnected: conn?.isConnected ?? false,
      credentialType: credentialsById[server.id]?.type ?? 'none',
      error: conn?.error,
      needsReauth: isNeedsReauthError(conn?.error),
    })
    if (decision.phase === 'authorized') {
      return { phase: 'authorized' }
    }
    if (decision.phase === 'needs-auth') {
      return { phase: 'needs-auth' }
    }
    return null
  }

  /** A genuine connection failure: enabled, not connected, has an error, and
   *  not an OAuth needs-auth case (those get the Authorize affordance instead). */
  const getConnectionError = (server: ConnectionsListServer): Error | null => {
    const conn = connectionFor(server.id)
    const oauthState = getOAuthCardState(server)
    return server.enabled === 1 && !conn?.isConnected && conn?.error && oauthState === null ? conn.error : null
  }

  /** The detail's view of a connection failure: its translated reason, when the error carries one. */
  const detailConnectionError = (server: ConnectionsListServer) => {
    const error = getConnectionError(server)
    if (!error) {
      return null
    }
    // A token refresh through the backend OAuth relay (pre-registered clients) fails for reasons the URL can't fix.
    const reason =
      getIntegrationOAuthErrorMessage(error) ?? mcpConnectionErrorMessage(error, isProxiedOrgServer(server.id))
    return { reason: reason ? i18n._(reason) : null }
  }

  const rowStatus = (server: ConnectionsListServer): StatusState =>
    getConnectionError(server) ? 'error' : getConnectionStatus(server)

  // Completes OAuth when navigated back from `/oauth/callback` with the code,
  // state and iss in `location.state`. Both flows land on this page now: the
  // MCP hook claims callbacks belonging to its pending handshake (nonce match);
  // everything else is an integrations (Google/Microsoft) callback.
  useConnectionsOAuthCallback({
    locationState: location.state,
    processMcpCallback: async (callback) => {
      if (getMcpSearchProvider(getMcpOAuthState().serverId)) {
        await authorization.processMcpCallback(callback)
        dispatch({ type: 'NAVIGATION_STATE_CONSUMED' })
        return
      }
      return processCallback(callback)
    },
    processIntegrationCallback: integrationsController.processCallback,
    getIntegrationProvider: getPendingIntegrationProvider,
    dispatch,
  })

  // ---------------------------------------------------------------------------
  // Panel derivation
  // ---------------------------------------------------------------------------

  // Deriving from the live lists means the panel follows sync: if the active
  // server is deleted on another device, `activeServer` turns undefined and
  // the panel closes on its own.
  const activeIntegration =
    selected?.kind === 'integration' ? integrationsController.integrations.find((i) => i.id === selected.id) : undefined
  const activeServer = selected?.kind === 'server' ? servers.find((s) => s.id === selected.id) : undefined
  const activeOrgServer =
    selected?.kind === 'server' && !activeServer ? orgServers.find((s) => s.id === selected.id) : undefined

  /** What a server's detail panel shows of its live connection. */
  const serverDetailState = (server: ConnectionsListServer) => {
    // Tools render only for the LIVE connection — after a drop the panel
    // shows its error state, never the previous connection's cached list.
    // (During an in-place reconnect, e.g. re-authorize, isConnected stays
    // true so the list doesn't blink.)
    const tools = connectionFor(server.id)?.isConnected ? (serverTools[server.id] ?? []) : []
    return {
      server,
      status: getConnectionStatus(server),
      connectionError: detailConnectionError(server),
      actionError: serverError?.serverId === server.id ? serverError.message : null,
      oauthState: getOAuthCardState(server),
      tools,
      isRetrying: retryingServerId === server.id,
      onRetry: () => handleRetryConnection(server.id),
      onClose: closePanel,
    }
  }

  const renderPanel = () => {
    if (selected?.kind === 'add-memory-provider') {
      const provider = memoryMcpProviders.find(({ id }) => id === selected.id)!
      return (
        <DetailPanel title={provider.name} icon={<MemoryProviderLogo provider={provider.id} />} onClose={closePanel}>
          <MemoryProviderForm
            key={provider.id}
            provider={provider}
            pending={!areServersReady || isAddAuthorizePending}
            error={dialogError ?? addError}
            onBack={backToPicker}
            onCancel={cancelMemoryAuthorization}
            onConnect={async (url, name) => {
              const attempt = memoryConnectionAttempt.begin()
              if (!attempt) {
                return
              }
              const identity = getIdentitySignal()
              clearDialogError()
              dispatch({ type: 'FORM_RESET' })
              try {
                const currentServers = await getRemoteMcpServers(db)
                if (!attempt.isCurrent() || identity.aborted) {
                  return
                }
                const existing = currentServers.find((server) => server.url && sameMemoryAddress(server.url, url))
                if (existing) {
                  dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'server', id: existing.id } })
                  if (existing.enabled !== 1 && !(await handleEnableConnection(existing))) {
                    return
                  }
                  if (attempt.isCurrent() && !identity.aborted) {
                    await startAuthorize(existing)
                  }
                  return
                }
                const serverId = uuidv7()
                const started = await startAddAndAuthorize({
                  serverId,
                  serverUrl: url,
                  createRow: () => createMcpServer(db, { id: serverId, name, url, type: 'http', enabled: 1 }),
                })
                if (started && attempt.isCurrent()) {
                  dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'server', id: serverId } })
                }
              } catch (error) {
                if (attempt.isCurrent()) {
                  dispatch({
                    type: 'ADD_FAILED',
                    error: error instanceof Error ? error.message : t`Failed to add MCP server`,
                  })
                }
              } finally {
                attempt.finish()
              }
            }}
          />
        </DetailPanel>
      )
    }
    if (form.isAddFormOpen) {
      return (
        <DetailPanel title={form.editingServerId ? t`Edit MCP Server` : t`Add MCP Server`} onClose={closePanel}>
          <McpServerForm
            form={form}
            mode={mode}
            onModeChange={formController.changeMode}
            jsonText={jsonText}
            onJsonTextChange={(value) => dispatch({ type: 'JSON_CHANGED', value })}
            errorPanel={formError}
            appNodeId={appNodeId}
            urlValidation={formController.urlValidation}
            isUrlReady={formController.isUrlReady}
            isSaveReady={formController.isSaveReady}
            isEditProbeWaived={formController.isEditProbeWaived}
            isAddAuthorizePending={isAddAuthorizePending}
            isSavePending={formController.updateMutation.isPending || formController.addMutation.isPending}
            isImportPending={formController.importMutation.isPending}
            onCancel={closePanel}
            onBack={!form.editingServerId ? backToPicker : undefined}
            onAddServer={formController.add}
            onUpdateServer={formController.update}
            onImportConfig={formController.importConfig}
            onAddAndAuthorize={formController.addAndAuthorize}
            onUrlKeyDown={formController.onUrlKeyDown}
          />
        </DetailPanel>
      )
    }
    if (selected?.kind === 'new') {
      return (
        <DetailPanel title={t`New Connection`} onClose={closePanel}>
          <NewConnectionPicker
            memoryOnly={surface?.memoryOnly}
            onMemoryProvider={(id) => {
              clearDialogError()
              dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'add-memory-provider', id } })
            }}
            otariEnabled={otariEnabled}
            onProvider={(id) => {
              const existing = aiProviders.find(
                (connection) => connection.provider === id && connection.authMethod === 'oauth',
              )
              dispatch({
                type: 'SELECTION_CHANGED',
                selection: existing
                  ? { kind: 'provider', id: existing.id, fromPicker: true }
                  : { kind: 'add-provider', id },
              })
            }}
            onMcp={openAddForm}
            integrations={integrationsController.integrations}
            onIntegration={(id) =>
              dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'integration', id, fromPicker: true } })
            }
          />
        </DetailPanel>
      )
    }
    const connection =
      selected?.kind === 'provider' ? aiProviders.find((provider) => provider.id === selected.id) : undefined
    if (connection) {
      return (
        <ProviderConnectionDetail
          key={`${connection.id}:${selected?.kind === 'provider' ? selected.action : ''}:${state.providerSaveVersion}`}
          initialAction={selected?.kind === 'provider' ? selected.action : undefined}
          onBack={selected?.kind === 'provider' && selected.fromPicker ? backToPicker : undefined}
          connection={connection}
          controls={providerConnections}
          authorization={authorization}
          onAddApiKey={() => selectConnection({ kind: 'add-provider', id: connection.provider, authMethod: 'api_key' })}
          onClose={closePanel}
        />
      )
    }
    if (selected?.kind === 'add-provider' && isProviderVisible(selected.id)) {
      return (
        <DetailPanel title={providerDisplayName(i18n, getProviderDefinition(selected.id))} onClose={closePanel}>
          <ProviderConnectionForm
            key={`${selected.id}:${selected.authMethod ?? 'oauth'}`}
            initialAuthMethod={selected.authMethod}
            provider={selected.id}
            existingOAuth={aiProviders.find(
              (connection) => connection.provider === selected.id && connection.authMethod === 'oauth',
            )}
            authorization={authorization}
            onSaved={providerSaved}
            onCancel={closePanel}
            onBack={backToPicker}
          />
        </DetailPanel>
      )
    }
    if (activeIntegration) {
      return (
        <IntegrationDetail
          key={`${activeIntegration.id}:${selected?.kind === 'integration' ? selected.action : ''}`}
          initialAction={selected?.kind === 'integration' ? selected.action : undefined}
          integration={activeIntegration}
          onBack={selected?.kind === 'integration' && selected.fromPicker ? backToPicker : undefined}
          tools={integrationsController.toolsFor(activeIntegration)}
          isProcessingCallback={isProcessingCallback}
          error={integrationError}
          onGetPro={integrationsController.getPro}
          onDisconnect={() => integrationsController.disconnect(activeIntegration)}
          onError={(error) => dispatch({ type: 'INTEGRATION_FAILED', error: error.message })}
          onClose={closePanel}
        />
      )
    }
    if (activeServer) {
      return (
        <McpServerDetail
          {...serverDetailState(activeServer)}
          onAuthorize={() => startAuthorize(activeServer)}
          onCancelAuthorize={cancelMemoryAuthorization}
          onEnable={() => {
            void handleEnableConnection(activeServer)
          }}
          onEdit={() => formController.edit(activeServer)}
          onDelete={() => dispatch({ type: 'DELETE_REQUESTED', server: activeServer })}
        />
      )
    }
    if (activeOrgServer) {
      return (
        <McpServerDetail {...serverDetailState(activeOrgServer)} notice={<Trans>Managed by your organization</Trans>} />
      )
    }
    // A slide-in panel just closes, but a page needs a body and its back link, or Settings goes blank.
    if (selected?.kind === 'server' && surface?.presentation === 'page' && areServersReady && areOrgServersReady) {
      return (
        <DetailPanel title={t`Connection not found`} onClose={closePanel}>
          <p className="text-sm text-muted-foreground">
            <Trans>This connection was removed, possibly on another device.</Trans>
          </p>
        </DetailPanel>
      )
    }
    return null
  }

  const cancelMemoryAuthorization = () => {
    memoryConnectionAttempt.cancel()
    memoryEnableAttempt.cancel()
    dispatch({ type: 'RETRY_SETTLED' })
    cancelAuthorization()
  }

  const closePanel = () => {
    authorization.cancel()
    cancelMemoryAuthorization()
    dispatch({ type: 'INTEGRATION_ERROR_CLEARED' })
    if (surface) {
      surface.onClose()
      return
    }
    if (form.isAddFormOpen) {
      formController.cancel()
      return
    }
    dispatch({ type: 'SELECTION_CHANGED', selection: null })
  }

  const backToPicker = () => {
    authorization.cancel()
    cancelMemoryAuthorization()
    if (form.isAddFormOpen) {
      formController.cancel()
    }
    dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'new', id: '' } })
  }

  const selectConnection = (next: NonNullable<ConnectionSelection>, toggle = false) => {
    authorization.cancel()
    cancelMemoryAuthorization()
    const isReselected = toggle && !form.isAddFormOpen && selected?.kind === next.kind && selected.id === next.id
    // Row clicks and context-menu actions both supersede the current form and authorization.
    if (form.isAddFormOpen) {
      formController.cancel()
    }
    dispatch({ type: 'SELECTION_CHANGED', selection: isReselected ? null : next })
  }

  const openAddForm = () => {
    authorization.cancel()
    cancelMemoryAuthorization()
    formController.cancel()
    dispatch({ type: 'SELECTION_CHANGED', selection: null })
    form.openAddForm()
  }

  /** Run an action against a stored server row, ignoring ids that no longer resolve (deleted mid-render). */
  const withServer = (id: string, action: (server: McpServer) => void) => {
    const server = servers.find((s) => s.id === id)
    if (server) {
      authorization.cancel()
      cancelMemoryAuthorization()
      action(server)
    }
  }

  // A step reached from the new-connection picker: drawn as a page, its back link returns to the picker.
  const isPickerStep =
    selected?.kind === 'add-memory-provider' ||
    selected?.kind === 'add-provider' ||
    (form.isAddFormOpen && !form.editingServerId) ||
    ((selected?.kind === 'provider' || selected?.kind === 'integration') && Boolean(selected.fromPicker))
  const step = renderPanel()
  const panel =
    step && isPickerStep ? (
      <DetailParentScope label={t`New Connection`} onBack={backToPicker}>
        {step}
      </DetailParentScope>
    ) : (
      step
    )
  const panelOpen = panel !== null

  const content = (
    <>
      {!surface && (
        <SettingsDrillIn backLabel={t`Connections`} detail={panel}>
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <ConnectionsList
              aiProviders={aiProviders}
              areProvidersReady={providerConnections.ready}
              isProviderTogglePending={providerConnections.pending}
              providerError={providerConnections.error ?? authorization.error}
              onToggleProvider={providerConnections.toggle}
              onEditProvider={(id) => selectConnection({ kind: 'provider', id, action: 'edit' })}
              onRemoveProvider={(id) => selectConnection({ kind: 'provider', id, action: 'remove' })}
              onRemoveIntegration={(id) => selectConnection({ kind: 'integration', id, action: 'remove' })}
              onSelectProvider={(id) => selectConnection({ kind: 'provider', id }, true)}
              integrations={integrationsController.integrations.filter((integration) => integration.isConnected)}
              areIntegrationsReady={integrationsController.areIntegrationsReady}
              servers={servers}
              orgServers={orgServers}
              areOrgServersReady={areOrgServersReady}
              areServersReady={areServersReady}
              serverStatus={rowStatus}
              activeKey={panelOpen && selected && !form.isAddFormOpen ? `${selected.kind}:${selected.id}` : null}
              onAdd={() => {
                authorization.cancel()
                formController.cancel()
                dispatch({ type: 'SELECTION_CHANGED', selection: { kind: 'new', id: '' } })
              }}
              onSelectIntegration={(id) => selectConnection({ kind: 'integration', id }, true)}
              onSelectServer={(id) => selectConnection({ kind: 'server', id }, true)}
              onToggleIntegration={integrationsController.toggle}
              onToggleServer={(id, enabled) => formController.toggleMutation.mutate({ id, enabled })}
              onEditServer={(id) => withServer(id, formController.edit)}
              onDeleteServer={(id) => withServer(id, (server) => dispatch({ type: 'DELETE_REQUESTED', server }))}
            />
          </div>
        </SettingsDrillIn>
      )}
      {surface?.presentation === 'page' && panel}
      {surface && surface.presentation !== 'page' && (
        <DetailPanelSurface open={surface.open} onClose={closePanel} onCloseComplete={surface.onCloseComplete}>
          {panel}
        </DetailPanelSurface>
      )}
      {providerConnections.pendingDisable && (
        <ConfirmActionDialog
          open
          title={t`Disable ${providerConnections.pendingDisable.name}?`}
          description={t`Models and search using this connection will be unavailable until you enable it again.`}
          confirmLabel={t`Disable connection`}
          onConfirm={providerConnections.confirmDisable}
          onCancel={providerConnections.cancelDisable}
        />
      )}
      {shouldClearNavigationState && location.state !== null && (!surface || location.state.oauth) && (
        <Navigate
          to={`${location.pathname}${location.search}${location.hash}`}
          replace
          state={surface ? { connectionOAuthReturn: location.state.connectionOAuthReturn } : null}
        />
      )}
      <AlertDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && dispatch({ type: 'DELETE_DISMISSED' })}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Delete Server</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>Delete this MCP server and its saved credentials?</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={formController.deleteMutation.isPending}>
              <Trans>Cancel</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={formController.deleteMutation.isPending}
              // Fire-and-forget: the mutation's onError/onSuccess own the outcome. A surface shows only the
              // deleted server, so it closes instead of staying open with nothing in it.
              onClick={() =>
                pendingDelete &&
                formController.deleteMutation.mutate(pendingDelete.id, { onSuccess: surface ? closePanel : undefined })
              }
            >
              {formController.deleteMutation.isPending ? <Trans>Deleting…</Trans> : <Trans>Delete</Trans>}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )

  return surface ? content : <div className="relative flex h-full">{content}</div>
}

export default ConnectionsPage
