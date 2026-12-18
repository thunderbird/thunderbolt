/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import type { UseFormReturn } from 'react-hook-form'
import type { z } from 'zod'

import { Button } from '@/components/ui/button'
import { Combobox, type ComboboxItem } from '@/components/ui/combobox'
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form'
import { FormFooter } from '@/components/ui/form-footer'
import { Input } from '@/components/ui/input'
import { ResponsiveModalCancel } from '@/components/ui/responsive-modal'
import { StatusCard } from '@/components/ui/status-card'
import type { Model } from '@/types'
import { ConnectionTestSection } from './connection-test-section'
import type { modelFormFieldsSchema } from './model-form-rules'
import type { ApiKeyEdit } from './model-policy'
import { SupportsToolsSwitch } from './supports-tools-switch'

/** The edit form's fields. `url` and `apiKey` render only with `credentials`. */
export type EditModelFormFields = z.infer<ReturnType<typeof modelFormFieldsSchema>>

/** What the form reads: the name, the model picker, the test and the tools switch. */
export type EditModelFormViewState = {
  form: UseFormReturn<EditModelFormFields>
  watchedModel: string
  modelItems: ComboboxItem[]
  isCustomModel: boolean
  isLoadingCatalog: boolean
  catalogError: string | null
  loadCatalog: () => void
  selectModel: (id: string) => void
  connection: Parameters<typeof ConnectionTestSection>[0]['connection']
  testConnection: () => void
  changeSupportsTools: (checked: boolean) => void
  isSaveDisabled: boolean
}

/** The URL and API-key fields of a model with no connection, and the key's state. */
type EditModelCredentials = {
  showUrl: boolean
  showApiKey: boolean
  hasStoredApiKey: boolean
  isStoredApiKeyLeftBehind: boolean
  apiKeyEdit: ApiKeyEdit
  changeUrl: (value: string) => void
  changeApiKey: (value: string) => void
  toggleClearApiKey: () => void
}

/** How the test decides it can run: from the device's key, or `canTest` when the key is elsewhere. */
type EditModelTestTarget = {
  provider?: Model['provider']
  apiKey: string | undefined
  hasOAuth?: boolean
  canTest?: boolean
}

type EditModelFormViewProps = {
  state: EditModelFormViewState
  test: EditModelTestTarget
  credentials?: EditModelCredentials
  /** Shown under the model field, e.g. a link to the model's connection. */
  connectionLink?: ReactNode
  /** Fields below the tools switch, e.g. the admin's prices and visibility. */
  extraFields?: ReactNode
  /** Shows the model id as fixed text: an upstream id the app cannot change. */
  isModelLocked?: boolean
  showToolsSwitch: boolean
  onCancel: () => void
  onSubmit: (values: EditModelFormFields) => void
  isPending: boolean
  submitError: string | null
}

/** Presentational model edit form; its state comes from the member's or the admin's hook. */
export const EditModelFormView = ({
  state,
  test,
  credentials,
  connectionLink,
  extraFields,
  isModelLocked = false,
  showToolsSwitch,
  onCancel,
  onSubmit,
  isPending,
  submitError,
}: EditModelFormViewProps) => {
  const { t } = useLingui()

  return (
    <Form {...state.form}>
      <form onSubmit={state.form.handleSubmit(onSubmit)} className="flex flex-1 flex-col gap-4 pb-2 pt-4">
        <FormField
          control={state.form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>
                <Trans>Name</Trans>
              </FormLabel>
              <FormControl>
                <Input {...field} className="rounded-lg" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={state.form.control}
          name="model"
          render={({ field }) => (
            <FormItem className="flex flex-col">
              <FormLabel>
                <Trans>Model</Trans>
              </FormLabel>
              <FormControl>
                {isModelLocked ? (
                  <Input {...field} disabled className="rounded-lg" />
                ) : state.isCustomModel ? (
                  <Input {...field} placeholder={t`e.g., gpt-4-turbo-preview`} className="rounded-lg" />
                ) : (
                  <Combobox
                    items={state.modelItems}
                    value={state.watchedModel}
                    onValueChange={state.selectModel}
                    onOpenChange={(open) => open && state.loadCatalog()}
                    placeholder={t`Select model…`}
                    searchPlaceholder={t`Search models…`}
                    emptyMessage={t`No models found.`}
                    loading={state.isLoadingCatalog}
                  />
                )}
              </FormControl>
              {state.catalogError && <p className="text-sm text-destructive">{state.catalogError}</p>}
              <FormMessage />
            </FormItem>
          )}
        />
        {connectionLink}
        {credentials?.showUrl && (
          <FormField
            control={state.form.control}
            name="url"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  <Trans>URL</Trans>
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    className="rounded-lg"
                    onChange={(event) => credentials.changeUrl(event.target.value)}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        {credentials?.showApiKey && (
          <FormField
            control={state.form.control}
            name="apiKey"
            render={({ field }) => (
              <FormItem>
                <FormLabel>
                  <Trans>API Key</Trans>
                </FormLabel>
                <FormControl>
                  <Input
                    type="password"
                    {...field}
                    onChange={(event) => credentials.changeApiKey(event.target.value)}
                    placeholder={credentials.hasStoredApiKey ? '••••••••••••••••' : 'sk-...'}
                    className="rounded-lg"
                  />
                </FormControl>
                {credentials.isStoredApiKeyLeftBehind && (
                  <p className="text-[length:var(--font-size-xs)] text-muted-foreground">
                    <Trans>
                      The saved API key is only sent to the URL it was saved for. Enter it again to use this URL.
                    </Trans>
                  </p>
                )}
                {credentials.hasStoredApiKey && (
                  <Button type="button" variant="ghost" className="mt-1" onClick={credentials.toggleClearApiKey}>
                    {credentials.apiKeyEdit.kind === 'clear' ? (
                      <Trans>Keep saved API key</Trans>
                    ) : (
                      <Trans>Clear saved API key</Trans>
                    )}
                  </Button>
                )}
                <FormMessage />
              </FormItem>
            )}
          />
        )}
        <ConnectionTestSection
          provider={test.provider}
          model={state.watchedModel}
          apiKey={test.apiKey}
          hasOAuth={test.hasOAuth}
          canTest={test.canTest}
          connection={state.connection}
          onTest={state.testConnection}
        />
        {showToolsSwitch && (
          <SupportsToolsSwitch
            checked={state.form.watch('supportsTools')}
            onCheckedChange={state.changeSupportsTools}
            disabled={state.connection.isTesting}
          />
        )}
        {extraFields}
        {submitError && (
          <StatusCard
            icon={<X className="h-4 w-4 text-destructive" />}
            title={t`Something went wrong`}
            description={submitError}
          />
        )}
        <FormFooter>
          <ResponsiveModalCancel onClick={onCancel} />
          <Button
            type="submit"
            isLoading={isPending}
            loadingLabel={t`Saving…`}
            disabled={isPending || state.isSaveDisabled}
          >
            <Trans>Save</Trans>
          </Button>
        </FormFooter>
      </form>
    </Form>
  )
}
