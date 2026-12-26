/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useReducer, useRef, useState } from 'react'
import { useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useDatabase } from '@/contexts'
import {
  getProviderConnectionRevision,
  resolveProviderConnection,
  saveProviderConnectionWithRevision,
  updateProviderConnection,
} from '@/dal/provider-connections'
import { getAvailableModels } from '@/dal/models'
import { createIdentityController } from '@/lib/identity-lifetime'
import { useReportConnectionEvent } from '@/lib/report-connection-event'
import { canConnectChatGPT } from '@/providers/chatgpt-auth'
import { useChatStore } from '@/chats/chat-store'
import { loadOtariSearchStatus } from '@/integrations/otari-search/capabilities'
import { useSearchProviderStore } from '@/stores/search-provider-store'
import { getProviderDefinition, type ProviderDefinition } from '@/providers/registry'
import type { ProviderAuthMethod, ProviderConnection, ProviderType, OAuthProviderType } from '@/providers/types'
import type { useProviderAuthorization } from '@/providers/use-provider-authorization'
import type { ConnectionProviderId } from '@/providers/catalog'
import { getOtariAuthorizationOrigin, isHostedOtariOrigin } from '@/lib/otari-auth'

type FormState = { name: string; authMethod: ProviderAuthMethod; url: string; apiKey: string; customUrl: boolean }
type FormAction = { [Key in keyof FormState]: { field: Key; value: FormState[Key] } }[keyof FormState]

/** What the fields read of a saved connection: a device one, or one stored elsewhere (the org's). */
type ProviderConnectionFieldsSource = {
  name: string
  url: string | null
  authMethod?: ProviderAuthMethod | null
}

/** Whether a URL is the user's own server rather than one the form offers: either otari.ai region counts as offered. */
const isCustomProviderUrl = (definition: ProviderDefinition<ConnectionProviderId>, url: string): boolean =>
  definition.id === 'otari' ? !isHostedOtariOrigin(getOtariAuthorizationOrigin(url)) : url !== definition.defaultUrl

/**
 * The provider form's field state and its validity, with no save: the caller owns where the
 * connection is stored. A new key is required unless the key is optional (`custom` by default), the
 * method is OAuth, or an edit leaves the credentials alone. Changes are judged against the connection as the
 * form opened with it, so a refetch mid-edit can't make the form resend another edit's values.
 */
export const useProviderConnectionFields = ({
  definition,
  connection,
  initialAuthMethod,
  initialUrl,
  mode = 'connect',
  keyOptional = definition.id === 'custom',
}: {
  definition: ProviderDefinition<ConnectionProviderId>
  connection?: ProviderConnectionFieldsSource
  initialAuthMethod?: ProviderAuthMethod
  /** A new connection's starting URL: the region an authorization returned from, or the saved sign-in's. */
  initialUrl?: string
  mode?: 'connect' | 'edit'
  /** Whether a save may go without a key, a URL change included: a provider whose key is optional. */
  keyOptional?: boolean
}) => {
  const [opened] = useState(connection)
  const startUrl = opened?.url ?? initialUrl
  const [state, dispatch] = useReducer(
    (state: FormState, action: FormAction): FormState => ({ ...state, [action.field]: action.value }),
    {
      name: opened?.name ?? definition.name,
      authMethod:
        opened?.authMethod ??
        initialAuthMethod ??
        (definition.oauth && (definition.id !== 'openai' || canConnectChatGPT()) ? 'oauth' : 'api_key'),
      url: startUrl ?? definition.defaultUrl ?? '',
      apiKey: '',
      customUrl: Boolean(startUrl && isCustomProviderUrl(definition, startUrl)),
    },
  )
  const editing = mode === 'edit'
  const oauthLocked = editing && opened?.authMethod === 'oauth'
  const urlChanged = state.url.trim() !== (opened?.url ?? definition.defaultUrl ?? '')
  const credentialsChanged = !editing || (!oauthLocked && (Boolean(state.apiKey.trim()) || urlChanged))
  const valid =
    Boolean(state.name.trim()) &&
    (!definition.requiresUrl || Boolean(state.url.trim())) &&
    (!credentialsChanged || state.authMethod === 'oauth' || keyOptional || Boolean(state.apiKey.trim())) &&
    (!editing || state.name.trim() !== opened?.name || credentialsChanged)
  return { ...state, dispatch, editing, oauthLocked, urlChanged, credentialsChanged, keyOptional, valid }
}

/** What the form view renders from: the fields, plus the caller's save state. */
export type ProviderConnectionFormState = ReturnType<typeof useProviderConnectionFields> & {
  definition: ProviderDefinition<ConnectionProviderId>
  busy: boolean
  submit: () => void
  error: string | null | undefined
}

/** Keeps new credentials only in the form until the connection DAL stores them locally. */
export const useProviderConnectionForm = ({
  provider,
  connection,
  existingOAuth,
  authorization,
  onSaved,
  mode = 'connect',
  initialAuthMethod,
}: {
  provider: ProviderType
  connection?: ProviderConnection
  existingOAuth?: ProviderConnection
  authorization: Omit<ReturnType<typeof useProviderAuthorization>, 'processMcpCallback'>
  onSaved: (id: string) => void
  mode?: 'connect' | 'edit'
  initialAuthMethod?: ProviderAuthMethod
}) => {
  const { t } = useLingui()
  const db = useDatabase()
  const queryClient = useQueryClient()
  const reportConnectionEvent = useReportConnectionEvent()
  const definition = getProviderDefinition(provider)
  const pending = useRef<ReturnType<typeof createIdentityController> | null>(null)
  useEffect(() => () => pending.current?.abort(), [])
  const state = useProviderConnectionFields({
    definition,
    connection,
    initialAuthMethod,
    // A failed sign-in reopens in the region it tried, which may not be the saved sign-in's.
    initialUrl: provider === 'otari' ? (authorization.returnedOtariUrl ?? existingOAuth?.url ?? undefined) : undefined,
    mode,
  })
  const { editing, credentialsChanged } = state
  const mutation = useMutation({
    mutationFn: async (controller: ReturnType<typeof createIdentityController>) => {
      if (editing && !credentialsChanged) {
        controller.signal.throwIfAborted()
        await updateProviderConnection(db, connection!.id, { name: state.name.trim() })
        reportConnectionEvent({
          action: 'user_connection.updated',
          target: { type: 'provider_connection', id: connection!.id },
          provider,
          authMethod: connection!.authMethod ?? undefined,
        })
        return {
          id: connection!.id,
          revision: (await getProviderConnectionRevision(db, connection!.id))!,
          controller,
          credentialsChanged: false,
        }
      }
      const saved = await saveProviderConnectionWithRevision(db, {
        id: connection?.id,
        provider,
        name: state.name.trim(),
        authMethod: 'api_key',
        url: definition.requiresUrl ? state.url.trim() : null,
        credentials: { apiKey: state.apiKey.trim() },
        enabled: connection ? connection.enabled === 1 : true,
        signal: controller.signal,
      })
      reportConnectionEvent({
        action: connection ? 'user_connection.credential_replaced' : 'user_connection.added',
        target: { type: 'provider_connection', id: saved.id },
        provider,
        authMethod: 'api_key',
      })
      return { ...saved, controller, credentialsChanged: true }
    },
    onSuccess: async ({ id, revision, controller, credentialsChanged }) => {
      const assertCurrent = async () => {
        const current = await getProviderConnectionRevision(db, id)
        controller.signal.throwIfAborted()
        if (current !== revision) {
          throw new Error('Provider connection changed after saving')
        }
      }
      await assertCurrent()
      if (credentialsChanged && provider === 'tinfoil') {
        useSearchProviderStore.getState().configureProviderSearch(id, 'available', { select: false })
      }
      if (credentialsChanged && provider === 'otari' && connection?.enabled !== 0) {
        const resolved = await resolveProviderConnection(db, id)
        controller.signal.throwIfAborted()
        const status = await loadOtariSearchStatus(
          resolved.connection.url!,
          resolved.apiKey,
          AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        )
        await assertCurrent()
        useSearchProviderStore.getState().configureProviderSearch(id, status, { select: false })
      }
      const models = await getAvailableModels(db)
      controller.signal.throwIfAborted()
      useChatStore.getState().setModels(models)
      await queryClient.invalidateQueries({ queryKey: ['provider-connections'] })
      await queryClient.invalidateQueries({ queryKey: ['models'] })
      await assertCurrent()
      onSaved(id)
    },
    onSettled: (_result, _error, controller) => {
      if (pending.current === controller) {
        pending.current = null
      }
    },
  })
  const busy = mutation.isPending || authorization.isPending
  const submit = () => {
    if (!state.valid || busy || pending.current) {
      return
    }
    if (!editing && state.authMethod === 'oauth' && definition.oauth) {
      void authorization.authorize({
        provider: provider as OAuthProviderType,
        name: existingOAuth?.name ?? state.name.trim(),
        // Otari shows its region picker for a saved sign-in too, so the field holds the choice.
        url: provider === 'otari' ? state.url : (existingOAuth?.url ?? state.url),
        id: existingOAuth?.id ?? connection?.id,
      })
      return
    }
    const controller = createIdentityController()
    pending.current = controller
    mutation.mutate(controller)
  }
  return {
    ...state,
    definition,
    busy,
    submit,
    error: mutation.isError ? t`Could not save the connection. Try again.` : authorization.error,
  }
}
