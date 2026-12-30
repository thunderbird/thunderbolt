/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Check, X } from 'lucide-react'
import type { ReactNode } from 'react'
import { BackButton } from '@/components/ui/back-button'
import { Button } from '@/components/ui/button'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LabelTooltip } from '@/components/ui/label-tooltip'
import { StatusCard } from '@/components/ui/status-card'
import { OtariRegionSelect } from '@/components/otari-connection'
import { ProviderConnectionButton } from '@/components/provider-connection-button'
import { getOtariAuthorizationOrigin, getOtariEndpoints } from '@/lib/otari-auth'
import type { ProviderAuthMethod, ProviderConnection, ProviderType } from '@/providers/types'
import type { useProviderAuthorization } from '@/providers/use-provider-authorization'
import { type ProviderConnectionFormState, useProviderConnectionForm } from './use-provider-connection-form'
import { ProviderConnectionIcon } from './provider-connection-icon'
import { cn } from '@/lib/utils'
import { canConnectChatGPT } from '@/providers/chatgpt-auth'
import { ConnectionSetupFooter } from './connection-setup-footer'
import { providerDisplayName } from './display'
import { ChatGPTAccountPicker } from './chatgpt-account-picker'
import { ProviderConnectionSummary } from './provider-connection-summary'

/** Adds, reconnects, or edits a provider without requiring a model. */
export const ProviderConnectionForm = ({
  provider,
  connection,
  existingOAuth,
  authorization,
  onSaved,
  onCancel,
  onBack,
  onAddApiKey,
  mode = 'connect',
  initialAuthMethod,
  hideName = false,
}: {
  provider: ProviderType
  connection?: ProviderConnection
  existingOAuth?: ProviderConnection
  authorization: Omit<ReturnType<typeof useProviderAuthorization>, 'processMcpCallback'>
  onSaved: (id: string) => void
  onCancel: () => void
  onBack?: () => void
  onAddApiKey?: () => void
  mode?: 'connect' | 'edit'
  initialAuthMethod?: ProviderAuthMethod
  hideName?: boolean
}) => {
  const state = useProviderConnectionForm({
    provider,
    connection,
    existingOAuth,
    authorization,
    onSaved,
    mode,
    initialAuthMethod,
  })
  return (
    <ProviderConnectionFormView
      state={state}
      connection={connection}
      existingOAuth={existingOAuth}
      authorization={authorization}
      onSaved={onSaved}
      onCancel={onCancel}
      onBack={onBack}
      onAddApiKey={onAddApiKey}
      hideName={hideName}
    />
  )
}

/** A connection test the caller runs, and its outcome once it has one. */
export type ProviderConnectionTest = {
  run: () => void
  isTesting: boolean
  result: { ok: boolean; title: string; description?: string } | null
}

/** A Test connection button and, once it has run, its outcome. */
export const ProviderConnectionTestControl = ({ test }: { test: ProviderConnectionTest }) => (
  <>
    <Button type="button" variant="outline" className="w-full" onClick={test.run} disabled={test.isTesting}>
      {test.isTesting ? <Trans>Testing connection…</Trans> : <Trans>Test connection</Trans>}
    </Button>
    {test.result && (
      <StatusCard
        role="status"
        icon={
          test.result.ok ? (
            <Check className="h-4 w-4 text-success" aria-hidden="true" />
          ) : (
            <X className="h-4 w-4 text-destructive" aria-hidden="true" />
          )
        }
        title={test.result.title}
        description={test.result.description}
      />
    )}
  </>
)

/**
 * The provider form's fields and footer, for state the caller owns. Without `authorization`
 * every sign-in branch is hidden, so only the API-key form shows.
 */
export const ProviderConnectionFormView = ({
  state,
  connection,
  existingOAuth,
  authorization,
  onSaved,
  onCancel,
  onBack,
  onAddApiKey,
  hideName = false,
  credentialTooltip,
  storedKeyLabel,
  submitLabel,
  test,
}: {
  state: ProviderConnectionFormState
  connection?: { id: string }
  existingOAuth?: ProviderConnection
  authorization?: Omit<ReturnType<typeof useProviderAuthorization>, 'processMcpCallback'>
  /** Hands over an existing sign-in; only the sign-in branches call it. */
  onSaved?: (id: string) => void
  onCancel: () => void
  onBack?: () => void
  onAddApiKey?: () => void
  hideName?: boolean
  /** Under the API key. Defaults to saying credentials stay on this device. */
  credentialTooltip?: ReactNode
  /** The API key's placeholder while an edit keeps the stored key. */
  storedKeyLabel?: string
  /** The create button's label. Defaults to Continue with `onBack`, Save connection without. */
  submitLabel?: ReactNode
  test?: ProviderConnectionTest
}) => {
  const { i18n, t } = useLingui()
  const provider = state.definition.id
  const canSignIn = Boolean(authorization) && state.definition.oauth
  const name = providerDisplayName(i18n, state.definition)
  const oauthConnect = canSignIn && state.authMethod === 'oauth' && !state.editing
  const existingSignIn = canSignIn && !connection && state.authMethod === 'oauth' ? existingOAuth : undefined
  const urlPlaceholder = () => {
    if (provider === 'otari') {
      return t`http://localhost:8099`
    }
    return provider === 'haystack'
      ? t`https://api.cloud.deepset.ai/api/v1/workspaces/<workspace>`
      : t`http://localhost:11434/v1`
  }
  const toggleAuthMethod = () => {
    authorization?.cancel()
    if (state.authMethod === 'api_key' && existingOAuth) {
      onSaved?.(existingOAuth.id)
      return
    }
    state.dispatch({ field: 'authMethod', value: state.authMethod === 'oauth' ? 'api_key' : 'oauth' })
  }
  if (existingSignIn?.connected) {
    return (
      <>
        <ProviderConnectionSummary connection={existingSignIn} onAddApiKey={toggleAuthMethod} />
        {onBack && <ConnectionSetupFooter onBack={onBack} onContinue={() => onSaved?.(existingSignIn.id)} ready />}
      </>
    )
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        state.submit()
      }}
      className={cn('flex flex-1 flex-col gap-4', oauthConnect && 'items-center pt-8')}
    >
      {oauthConnect && (
        <span className="mb-2 flex size-14 items-center justify-center rounded-2xl border border-border/60 bg-muted/40">
          <ProviderConnectionIcon provider={provider} />
        </span>
      )}
      {!hideName && !existingSignIn && !oauthConnect && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="connection-name">
            <Trans>Name</Trans>
          </Label>
          <Input
            id="connection-name"
            value={state.name}
            onChange={(event) => state.dispatch({ field: 'name', value: event.target.value })}
            required
            disabled={state.busy}
            autoComplete="off"
            autoFocus={state.editing}
          />
        </div>
      )}
      {existingSignIn && (
        <p className="text-sm text-muted-foreground">
          <Trans>Sign in to reconnect {name} on this device.</Trans>
        </p>
      )}
      {!existingSignIn &&
        !state.oauthLocked &&
        state.definition.requiresUrl &&
        (state.editing || provider !== 'otari' || state.customUrl) && (
          <div className="flex w-full flex-col gap-2">
            <Label htmlFor="connection-url">
              <Trans>Server URL</Trans>
            </Label>
            <Input
              id="connection-url"
              type="url"
              value={state.url}
              onChange={(event) => state.dispatch({ field: 'url', value: event.target.value })}
              placeholder={urlPlaceholder()}
              required
              disabled={state.busy || state.oauthLocked}
              autoComplete="url"
              autoFocus={provider === 'otari' && !state.editing}
            />
          </div>
        )}
      {provider === 'otari' && !state.editing && !state.customUrl && (
        <OtariRegionSelect
          id="connection-region"
          origin={getOtariAuthorizationOrigin(state.url)}
          disabled={state.busy}
          onChange={(origin) => state.dispatch({ field: 'url', value: getOtariEndpoints(origin).api })}
        />
      )}
      {state.authMethod === 'api_key' && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2">
            <Label htmlFor="connection-api-key">
              {state.keyOptional ? <Trans>API key (optional)</Trans> : <Trans>API key</Trans>}
            </Label>
            {credentialTooltip && <LabelTooltip>{credentialTooltip}</LabelTooltip>}
          </div>
          <Input
            id="connection-api-key"
            type="password"
            value={state.apiKey}
            onChange={(event) => state.dispatch({ field: 'apiKey', value: event.target.value })}
            required={!state.keyOptional && (!state.editing || state.urlChanged)}
            disabled={state.busy || state.oauthLocked}
            autoComplete="off"
            aria-describedby={credentialTooltip ? undefined : 'connection-api-key-help'}
            placeholder={state.editing && !state.urlChanged ? (storedKeyLabel ?? t`********`) : undefined}
          />
          {!credentialTooltip && (
            <p id="connection-api-key-help" className="text-xs text-muted-foreground">
              <Trans>Credentials stay on this device.</Trans>
            </p>
          )}
        </div>
      )}
      {test && <ProviderConnectionTestControl test={test} />}
      {authorization?.manual && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="connection-code">
            <Trans>Authorization code</Trans>
          </Label>
          <Input
            id="connection-code"
            value={authorization.manual.code}
            onChange={(event) => authorization.manual?.setCode(event.target.value)}
            autoComplete="off"
          />
          <Button type="button" onClick={authorization.manual.submit} disabled={!authorization.manual.code.trim()}>
            <Trans>Complete connection</Trans>
          </Button>
        </div>
      )}
      {state.error && (
        <p role="alert" className="text-sm text-destructive">
          {state.error}
        </p>
      )}
      {oauthConnect && authorization && (
        <ProviderConnectionButton
          isConnected={false}
          isProcessing={authorization.isPending}
          connectLabel={provider === 'openai' ? t`Continue with ChatGPT` : t`Connect ${name}`}
          disabled={(!state.valid && !authorization.isPending) || (provider === 'openai' && !canConnectChatGPT())}
          onConnect={state.submit}
          onCancel={authorization.cancel}
        />
      )}
      {oauthConnect && authorization && provider === 'openai' && canConnectChatGPT() && (
        <ChatGPTAccountPicker
          isPending={false}
          disabled={state.busy}
          onCancel={authorization.cancel}
          onChoose={(chatGPTAccountId) =>
            authorization.authorize({
              provider: 'openai',
              id: existingOAuth?.id ?? connection?.id,
              name: existingOAuth?.name ?? state.name.trim(),
              chatGPTAccountId,
            })
          }
        />
      )}
      <div
        className={cn('flex gap-x-4 empty:hidden', oauthConnect ? 'flex-col items-center' : 'flex-wrap justify-end')}
      >
        {provider === 'otari' && !state.customUrl && !existingSignIn && !state.editing && (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="px-0 text-xs font-normal text-muted-foreground"
            disabled={state.busy}
            onClick={() => state.dispatch({ field: 'customUrl', value: true })}
          >
            <Trans>Custom URL</Trans>
          </Button>
        )}
        {canSignIn &&
          !state.editing &&
          (connection ? state.authMethod === 'oauth' && onAddApiKey : provider !== 'openai' || canConnectChatGPT()) && (
            <Button
              type="button"
              variant="link"
              size="sm"
              className="px-0 text-xs font-normal text-muted-foreground"
              disabled={state.busy}
              onClick={connection ? onAddApiKey : toggleAuthMethod}
            >
              {existingSignIn || connection ? (
                <Trans>Add another instance via API key</Trans>
              ) : state.authMethod === 'oauth' ? (
                <Trans>Use API Key instead</Trans>
              ) : (
                <Trans>Use sign-in instead</Trans>
              )}
            </Button>
          )}
      </div>
      {state.definition.oauth && provider === 'openai' && !canConnectChatGPT() && !state.editing && (
        <p className="text-xs text-muted-foreground">
          <Trans>ChatGPT sign-in is available in the desktop app. You can use an OpenAI API key here.</Trans>
        </p>
      )}
      {(!oauthConnect || onBack) && (
        <FormFooter className={cn('items-center self-stretch', onBack && 'justify-between')}>
          {onBack ? (
            <BackButton onClick={onBack} disabled={state.busy && !oauthConnect} />
          ) : (
            <Button type="button" variant="outline" onClick={onCancel} disabled={state.busy}>
              <Trans>Cancel</Trans>
            </Button>
          )}
          <Button
            type="submit"
            isLoading={!oauthConnect && state.busy}
            disabled={oauthConnect || !state.valid || state.busy}
          >
            {state.editing ? (
              <Trans>Save Changes</Trans>
            ) : submitLabel ? (
              submitLabel
            ) : onBack ? (
              <Trans>Continue</Trans>
            ) : (
              <Trans>Save connection</Trans>
            )}
          </Button>
        </FormFooter>
      )}
    </form>
  )
}
