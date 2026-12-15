/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useLingui } from '@lingui/react/macro'
import { useMemo, type Dispatch } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'

import { AppLogo } from '@/components/app-logo'
import type { ToolItem } from '@/components/available-tools'
import { GoogleIcon, MicrosoftIcon } from '@/components/provider-icons'
import { disconnectOAuthProvider, setGoogleMcpEnabled, setIntegrationEnabled, updateSettings } from '@/dal'
import type { AnyDrizzleDatabase } from '@/db/database-interface'
import { useServerAuthentication } from '@/hooks/use-local-providers'
import { useIntegrationStatus } from '@/hooks/use-integration-status'
import { useOAuthConnect } from '@/hooks/use-oauth-connect'
import { useSettings } from '@/hooks/use-settings'
import { isGoogleMcpServerId } from '@/integrations/google-mcp/services'
import { configs as microsoftToolConfigs } from '@/integrations/microsoft/tools'
import { configs as proToolConfigs } from '@/integrations/thunderbolt-pro/tools'
import { getProStatus } from '@/integrations/thunderbolt-pro/utils'
import type { OAuthProvider } from '@/lib/auth'
import type { ConnectionsPageAction } from './page-state'
import type { GoogleProductError } from './reauth'
import type { Integration } from './types'
import { useReportConnectionEvent } from '@/lib/report-connection-event'

type IntegrationsControllerOptions = {
  db: AnyDrizzleDatabase
  dispatch: Dispatch<ConnectionsPageAction>
  /** Live tool names by MCP server id; Google's come from its built-in servers. */
  serverTools: Record<string, string[]>
  /** A live Google MCP connection was refused its token and needs a new consent. */
  googleNeedsReauth: boolean
  /** Google products whose connection failed for another reason, such as a disabled API. */
  googleProductErrors: GoogleProductError[]
}

const isOAuthProvider = (provider: Integration['provider']): provider is OAuthProvider =>
  provider === 'google' || provider === 'microsoft'

/** Owns integration queries, status derivation, OAuth completion, and mutations. */
export const useIntegrationsController = ({
  db,
  dispatch,
  serverTools,
  googleNeedsReauth,
  googleProductErrors,
}: IntegrationsControllerOptions) => {
  const { t } = useLingui()
  const queryClient = useQueryClient()
  const reportConnectionEvent = useReportConnectionEvent()
  const authenticated = useServerAuthentication()
  const integrationSettings = useSettings({ integrations_pro_is_enabled: false })
  const { data: status, isLoading: isStatusLoading } = useIntegrationStatus()
  const { data: proStatus } = useQuery({ queryKey: ['proStatus'], queryFn: getProStatus, enabled: authenticated })
  const areIntegrationsReady =
    !isStatusLoading &&
    (!authenticated || (!integrationSettings.integrationsProIsEnabled.isLoading && proStatus !== undefined))

  const integrations = useMemo((): Integration[] => {
    const isProUser = proStatus?.isProUser ?? false
    const available: Integration[] = [
      {
        id: 'thunderbolt',
        name: 'Thunderbolt',
        provider: 'thunderbolt-pro',
        connectLabel: t`Get Pro`,
        icon: <AppLogo size={20} alt="" />,
        isEnabled: isProUser && integrationSettings.integrationsProIsEnabled.value,
        isConnected: isProUser,
      },
      {
        id: 'google',
        name: 'Google',
        provider: 'google',
        connectLabel: t`Connect Google`,
        icon: <GoogleIcon />,
        isEnabled: status?.googleEnabled ?? false,
        isConnected: status?.googleConnected ?? false,
        userEmail: status?.googleEmail ?? undefined,
        needsReconnect: (status?.googleNeedsReconnect ?? false) || googleNeedsReauth,
        productErrors: googleProductErrors,
      },
      {
        id: 'microsoft',
        name: 'Microsoft',
        provider: 'microsoft',
        connectLabel: t`Connect Microsoft`,
        icon: <MicrosoftIcon />,
        isEnabled: status?.microsoftEnabled ?? false,
        isConnected: status?.microsoftConnected ?? false,
        userEmail: status?.microsoftEmail ?? undefined,
      },
    ]
    return available.filter((integration) => integration.provider !== 'thunderbolt-pro' || authenticated)
  }, [
    authenticated,
    googleNeedsReauth,
    googleProductErrors,
    integrationSettings.integrationsProIsEnabled.value,
    proStatus?.isProUser,
    status,
    t,
  ])

  const googleTools = Object.entries(serverTools)
    .filter(([id]) => isGoogleMcpServerId(id))
    .flatMap(([, names]) => names.map((name) => ({ name })))

  const toolConfigsByProvider: Record<Integration['provider'], { name: string; description?: string }[]> = {
    'thunderbolt-pro': proToolConfigs,
    google: googleTools,
    microsoft: microsoftToolConfigs,
  }

  const toolsFor = (integration: Integration): ToolItem[] => {
    const enabled = integration.isConnected && integration.isEnabled
    return toolConfigsByProvider[integration.provider].map((config) => ({
      name: config.name,
      description: config.description,
      enabled,
    }))
  }

  const { processCallback } = useOAuthConnect({
    onError: (error) => dispatch({ type: 'INTEGRATION_FAILED', error: error.message }),
    returnContext: 'integrations',
  })

  const disconnect = async (integration: Integration) => {
    if (!isOAuthProvider(integration.provider)) {
      return
    }
    try {
      await disconnectOAuthProvider(db, integration.provider)
      reportConnectionEvent({
        action: 'user_connection.removed',
        target: { type: 'integration', id: integration.provider },
        provider: integration.provider,
        authMethod: 'oauth',
      })
      await queryClient.invalidateQueries({ queryKey: ['integrationStatus'] })
    } catch (error) {
      console.error('Failed to disconnect integration', error)
      dispatch({
        type: 'INTEGRATION_FAILED',
        error: error instanceof Error ? error.message : t`Failed to disconnect integration`,
      })
    }
  }

  const toggle = async (integration: Integration, enabled: boolean) => {
    try {
      if (integration.provider === 'thunderbolt-pro') {
        await updateSettings(db, { integrations_pro_is_enabled: enabled.toString() })
      } else if (integration.provider === 'google') {
        await setGoogleMcpEnabled(db, enabled)
        await queryClient.invalidateQueries({ queryKey: ['integrationStatus'] })
      } else {
        await setIntegrationEnabled(db, integration.provider, enabled)
        await queryClient.invalidateQueries({ queryKey: ['integrationStatus'] })
      }
    } catch (error) {
      console.error('Failed to update integration', error)
      dispatch({
        type: 'INTEGRATION_FAILED',
        error: error instanceof Error ? error.message : t`Failed to update integration`,
      })
    }
  }

  // Placeholder until the real upgrade flow exists (billing not built yet).
  // Devs: pro status comes from getProStatus in src/integrations/thunderbolt-pro/utils.ts.
  const getPro = () => {
    alert(t`Thunderbolt Pro is not available yet. Stay tuned!`)
  }

  return { integrations, areIntegrationsReady, toolsFor, processCallback, disconnect, toggle, getPro }
}
