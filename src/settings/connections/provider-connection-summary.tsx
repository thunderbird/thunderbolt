/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Check } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { getProviderDefinition, type ProviderDefinition } from '@/providers/registry'
import type { ProviderConnection, ProviderType } from '@/providers/types'
import { providerDisplayName } from './display'
import type { ConnectionProviderId } from '@/providers/catalog'
import { ProviderConnectionIcon } from './provider-connection-icon'

/** What the summary reads of a connection, whose provider is `Id`. */
type SummaryConnection<Id extends ConnectionProviderId> = Pick<ProviderConnection, 'url'> &
  Partial<Pick<ProviderConnection, 'authMethod' | 'connected' | 'needsConsent'>> & { provider: Id }

/** A device connection, named from the registry, or one the registry doesn't hold, with its definition. */
type SummarySource =
  | { connection: SummaryConnection<ProviderType>; definition?: undefined }
  | { connection: SummaryConnection<ConnectionProviderId>; definition: ProviderDefinition<ConnectionProviderId> }

/** Shared saved-connection summary; only OAuth sign-ins carry an authorization check. */
export const ProviderConnectionSummary = ({
  onAddApiKey,
  children,
  ...source
}: SummarySource & {
  onAddApiKey?: () => void
  children?: ReactNode
}) => {
  const { i18n } = useLingui()
  const { connection } = source
  const definition = source.definition ? source.definition : getProviderDefinition(source.connection.provider)
  const name =
    connection.provider === 'openai' && connection.authMethod === 'oauth'
      ? 'ChatGPT'
      : providerDisplayName(i18n, definition)
  const oauth = connection.authMethod === 'oauth'
  const signedIn = oauth && (connection.connected || connection.needsConsent)
  const customUrl = connection.url && connection.url !== definition.defaultUrl ? connection.url : null
  return (
    <div className="flex flex-col items-center gap-6 px-4 py-8 text-center">
      <div className="relative">
        <span className="flex size-14 items-center justify-center rounded-2xl border border-border/60 bg-muted/40">
          <ProviderConnectionIcon provider={connection.provider} />
        </span>
        {signedIn && (
          <span className="absolute -bottom-0.5 -right-0.5 flex size-5 items-center justify-center rounded-full bg-brand text-brand-foreground ring-2 ring-sidebar [background-image:var(--gradient-brand)]">
            <Check className="size-3" aria-hidden="true" />
          </span>
        )}
      </div>
      <div role="status" className="flex max-w-full flex-col gap-2">
        <h3 className="text-xl font-medium tracking-tight">
          {connection.needsConsent ? (
            <Trans>Signed in to {name}</Trans>
          ) : signedIn ? (
            <Trans>Connected to {name}</Trans>
          ) : (
            name
          )}
        </h3>
        {connection.needsConsent && (
          <p className="text-sm text-muted-foreground">
            <Trans>Allow access to your ChatGPT plan to use its models. You can also add an API-key connection.</Trans>
          </p>
        )}
        {customUrl && <p className="break-all text-sm text-muted-foreground">{customUrl}</p>}
      </div>
      {children}
      {onAddApiKey && (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto whitespace-normal px-0 text-xs font-normal text-muted-foreground hover:text-foreground"
          onClick={onAddApiKey}
        >
          <Trans>Add another instance via API key</Trans>
        </Button>
      )}
    </div>
  )
}
