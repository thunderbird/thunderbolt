/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { plural } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Combobox } from '@/components/ui/combobox'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { getProviderDefinition } from '@/providers/registry'
import { providerTypes, type ProviderType } from '@/providers/types'
import { type ConnectionProviderId, ProviderConnectionIcon } from '@/settings/connections/provider-connection-icon'
import type { AvailableModel } from './model-catalog'
import { getModelDisplayName } from './model-display-name'

/** What the view reads. The member's `useAddProviderModels` returns it, and so does the admin's org hook. */
export type AddProviderModelsState = {
  connections: { id: string; name: string; provider: ConnectionProviderId }[]
  connectionId: string
  connection: { provider: ConnectionProviderId; connected: boolean } | undefined
  isLoading: boolean
  canLoad: boolean
  manual: boolean
  search: string
  manualId: string
  selected: string[]
  visibleModels: AvailableModel[]
  existingIds: Set<string>
  modelsWithoutTools: string[]
  isLoadingCatalog: boolean
  catalogError: string | null
  submitError: string | null
  isPending: boolean
  canSubmit: boolean
  changeConnection: (id: string) => void
  toggleModel: (id: string) => void
  setSearch: (value: string) => void
  setManual: (value: boolean) => void
  setManualId: (value: string) => void
  refresh: () => void
  submit: () => void
  onCancel: () => void
}

type AddProviderModelsProps = AddProviderModelsState & {
  /** Where "Manage connections" goes. */
  manageConnectionsTo?: string
  /** The provider's name, which the connection search also matches. */
  getProviderName?: (provider: ConnectionProviderId) => string
  /** Fields for the models picked, shown under the picker, e.g. the admin's visibility and prices. */
  extra?: ReactNode
}

const isDeviceProvider = (provider: ConnectionProviderId): provider is ProviderType =>
  (providerTypes as readonly string[]).includes(provider)

/** The device registry's name for a provider; an org-only provider has none, so its id stands in. */
const deviceProviderName = (provider: ConnectionProviderId) =>
  isDeviceProvider(provider) ? getProviderDefinition(provider).name : provider

/** Connection-first, searchable model selection without copying provider credentials. */
export const AddProviderModels = ({
  manageConnectionsTo = '/settings/connections',
  getProviderName = deviceProviderName,
  extra,
  ...state
}: AddProviderModelsProps) => {
  const { t } = useLingui()
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        state.submit()
      }}
      className="flex min-h-0 flex-1 flex-col gap-4"
    >
      <div className="flex shrink-0 flex-col gap-2">
        <Label htmlFor="model-provider-connection">
          <Trans>Connection</Trans>
        </Label>
        <Combobox
          id="model-provider-connection"
          items={state.connections.map((connection) => ({
            id: connection.id,
            label: connection.name,
            filterValue: getProviderName(connection.provider),
            icon: <ProviderConnectionIcon provider={connection.provider} />,
          }))}
          value={state.connectionId}
          onValueChange={state.changeConnection}
          placeholder={t`Choose a connection`}
          searchPlaceholder={t`Search connections…`}
          emptyMessage={t`No model providers connected.`}
          loading={state.isLoading}
          disabled={state.isPending}
        />
        <Link
          to={manageConnectionsTo}
          onClick={state.onCancel}
          className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          <Trans>Manage connections</Trans>
        </Link>
      </div>
      {state.connection && !state.canLoad && (
        <p role="status" className="text-sm text-muted-foreground">
          {state.connection.connected ? (
            <Trans>Enable this connection to add models.</Trans>
          ) : (
            <Trans>Connect this provider on this device to add models.</Trans>
          )}
        </p>
      )}
      {state.canLoad && (
        <>
          {!state.manual && (
            <>
              <div className="flex shrink-0 flex-col gap-2">
                <Label htmlFor="add-provider-models">
                  <Trans>Models</Trans>
                </Label>
                <div className="flex items-center gap-2">
                  <Combobox
                    id="add-provider-models"
                    className="min-w-0 flex-1"
                    items={state.visibleModels.map((model) => ({
                      id: model.id,
                      label: getModelDisplayName(model),
                      description: state.existingIds.has(model.id) ? t`Added: ${model.id}` : model.id,
                      disabled: state.existingIds.has(model.id),
                    }))}
                    values={[...state.selected, ...state.existingIds]}
                    onToggleItem={state.toggleModel}
                    displayValue={
                      state.selected.length > 0
                        ? plural(state.selected.length, { one: '# model selected', other: '# models selected' })
                        : undefined
                    }
                    placeholder={t`Choose models`}
                    searchPlaceholder={t`Search models…`}
                    searchValue={state.search}
                    onSearchChange={state.setSearch}
                    emptyMessage={t`No models found.`}
                    loading={state.isLoadingCatalog}
                    disabled={state.isPending || state.isLoadingCatalog || !!state.catalogError}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground"
                    onClick={state.refresh}
                    disabled={state.isLoadingCatalog || state.isPending}
                    aria-label={t`Refresh models`}
                  >
                    <RefreshCw className="size-4" />
                  </Button>
                </div>
              </div>
              {state.isLoadingCatalog ? (
                <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  <Trans>Loading models…</Trans>
                </div>
              ) : (
                state.catalogError && (
                  <p role="alert" className="text-sm text-destructive">
                    {state.catalogError}
                  </p>
                )
              )}
            </>
          )}
          {state.connection?.provider === 'custom' && (
            <>
              <Button
                type="button"
                variant="link"
                className="shrink-0 self-start px-0 text-muted-foreground"
                disabled={state.isPending}
                onClick={() => state.setManual(!state.manual)}
              >
                {state.manual ? <Trans>Choose from available models</Trans> : <Trans>Enter a model ID</Trans>}
              </Button>
              {state.manual && (
                <div className="flex shrink-0 flex-col gap-2">
                  <Label htmlFor="manual-provider-model">
                    <Trans>Model ID</Trans>
                  </Label>
                  <Input
                    id="manual-provider-model"
                    value={state.manualId}
                    onChange={(event) => state.setManualId(event.target.value)}
                    placeholder={t`e.g., llama3.3`}
                    disabled={state.isPending}
                  />
                  {state.existingIds.has(state.manualId.trim()) && (
                    <p className="text-sm text-muted-foreground">
                      <Trans>This model has already been added.</Trans>
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
      {state.canLoad && extra}
      {state.submitError && (
        <p role="alert" className="text-sm text-destructive">
          {state.submitError}
        </p>
      )}
      {state.canLoad && state.modelsWithoutTools.length > 0 && (
        <p role="status" className="text-sm text-muted-foreground">
          <Trans>
            These models do not support tools and cannot use features like web search:{' '}
            {state.modelsWithoutTools.join(', ')}.
          </Trans>
        </p>
      )}
      <FormFooter>
        <Button type="button" variant="outline" onClick={state.onCancel} disabled={state.isPending}>
          <Trans>Cancel</Trans>
        </Button>
        <Button type="submit" disabled={!state.canSubmit} isLoading={state.isPending} loadingLabel={t`Adding…`}>
          <Trans>Add models</Trans>
        </Button>
      </FormFooter>
    </form>
  )
}
