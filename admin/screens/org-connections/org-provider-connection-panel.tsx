/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { KeyRound, SquarePen, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import {
  ProviderConnectionFormView,
  ProviderConnectionTestControl,
} from '@/settings/connections/provider-connection-form'
import type { ProviderDefinition } from '@/providers/registry'
import { providerDisplayName } from '@/settings/connections/display'
import { ProviderConnectionSummary } from '@/settings/connections/provider-connection-summary'
import type { OrgCreatableProviderType, OrgProviderConnection } from '@shared/org-connections'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { LabelTooltip } from '../../components/form-field'
import { InlineError } from '../../components/inline-error'
import { type ItemAction, ItemActionsMenu } from '../../components/item-actions'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { newConnectionItemId, providerConnectionItemId } from './org-connection-ids'
import { providerTestMutationOutcome } from './org-connection-test-copy'
import { getOrgProviderDefinition } from './org-provider-definitions'
import { useOrgProviderConnectionForm } from './use-org-provider-connection-form'

/**
 * What an admin can do to a connection, in its panel's ⋯ menu. Edit needs a provider admins can
 * create, and Remove key a custom connection with a key.
 */
const orgProviderConnectionActions = (
  page: ResourcePageState,
  connection: OrgProviderConnection,
  { isEditable, onRemoveKey }: { isEditable: boolean; onRemoveKey: () => void },
): ItemAction[] => {
  const itemId = providerConnectionItemId(connection.id)
  return [
    ...(isEditable
      ? [{ id: 'edit', label: <Trans>Edit</Trans>, icon: SquarePen, onSelect: () => page.edit(itemId) }]
      : []),
    ...(connection.provider === 'custom' && connection.credential.set
      ? [{ id: 'remove-key', label: <Trans>Remove key</Trans>, icon: KeyRound, onSelect: onRemoveKey }]
      : []),
    { id: 'remove', label: <Trans>Remove</Trans>, icon: Trash2, onSelect: () => page.patch({ removeId: itemId }) },
  ]
}

/** The key's line: its last 4, or that it has none. */
const KeyStatus = ({ connection }: { connection: OrgProviderConnection }) =>
  connection.credential.set ? <Trans>Key ending in ••••{connection.credential.last4}</Trans> : <Trans>No key</Trans>

/** A saved connection: the provider, its key's last 4, a test with the stored key, and its actions. */
const OrgProviderConnectionView = ({
  page,
  connection,
  creatable,
}: {
  page: ResourcePageState
  connection: OrgProviderConnection
  /** The provider's definition when admins can create it: only then can it be edited or tested. */
  creatable: ProviderDefinition<OrgCreatableProviderType> | undefined
}) => {
  const { i18n, t } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  const [isRemovingKey, setIsRemovingKey] = useState(false)
  const definition = getOrgProviderDefinition(connection.provider)
  const test = useMutation({
    mutationFn: (provider: OrgCreatableProviderType) =>
      api.orgConnections.test({ provider, connectionId: connection.id }),
  })
  const removeKey = useMutation({
    mutationFn: () => api.orgConnections.update(connection.id, { apiKey: null }),
    onSuccess: async () => {
      setIsRemovingKey(false)
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
    },
  })
  const outcome = providerTestMutationOutcome(i18n, test, connection.provider === 'custom')

  return (
    <DetailPanel
      // No subtitle: the summary under the header names the provider, as on the member's panel.
      title={connection.name}
      actions={
        <ItemActionsMenu
          actions={orgProviderConnectionActions(page, connection, {
            isEditable: Boolean(creatable),
            onRemoveKey: () => setIsRemovingKey(true),
          })}
        />
      }
      onClose={page.close}
    >
      <ProviderConnectionSummary
        connection={{ provider: connection.provider, url: connection.url }}
        definition={definition}
      />
      <DetailDivider />
      <section className="flex shrink-0 flex-col gap-2">
        <div className="flex items-center gap-1.5">
          <DetailSectionTitle>
            <Trans>API key</Trans>
          </DetailSectionTitle>
          <LabelTooltip>
            <Trans>Stored on the server and sent only to this URL. Members never see it.</Trans>
          </LabelTooltip>
        </div>
        <p className="text-base leading-snug text-foreground">
          <KeyStatus connection={connection} />
        </p>
      </section>
      {creatable && (
        <div className="flex shrink-0 flex-col gap-2">
          <ProviderConnectionTestControl
            test={{ run: () => test.mutate(creatable.id), isTesting: test.isPending, result: outcome }}
          />
        </div>
      )}
      <ConfirmActionDialog
        open={isRemovingKey}
        title={t`Remove the key from ${connection.name}?`}
        description={
          <>
            <Trans>Requests to this connection go out without a key.</Trans>
            <InlineError error={removeKey.error} className="mt-2" />
          </>
        }
        confirmLabel={t`Remove key`}
        isPending={removeKey.isPending}
        onCancel={() => {
          removeKey.reset()
          setIsRemovingKey(false)
        }}
        onConfirm={() => removeKey.mutate()}
      />
    </DetailPanel>
  )
}

/** The form that creates a connection, or edits one. */
const OrgProviderConnectionForm = ({
  page,
  definition,
  connection,
}: {
  page: ResourcePageState
  definition: ProviderDefinition<OrgCreatableProviderType>
  connection?: OrgProviderConnection
}) => {
  const { i18n, t } = useLingui()
  const { state, test } = useOrgProviderConnectionForm({
    definition,
    connection,
    onSaved: (id) => page.select(providerConnectionItemId(id)),
    onDirty: () => page.patch({ dirty: true }),
  })
  return (
    <DetailPanel title={connection ? t`Edit Connection` : providerDisplayName(i18n, definition)} onClose={page.close}>
      <ProviderConnectionFormView
        state={state}
        connection={connection}
        onCancel={connection ? page.cancelEdit : page.close}
        onBack={connection ? undefined : () => page.requestSelect(newConnectionItemId)}
        submitLabel={<Trans>Save connection</Trans>}
        credentialTooltip={<Trans>Stored on the server and sent only to this URL. Members never see it.</Trans>}
        storedKeyLabel={connection?.credential.set ? t`Key ending in ••••${connection.credential.last4}` : undefined}
        test={test}
      />
    </DetailPanel>
  )
}

/**
 * A provider connection's panel: the view, or the form that edits it. A `definition` with no
 * connection is the form that creates one.
 */
export const OrgProviderConnectionPanel = ({
  page,
  definition,
  connection,
}: {
  page: ResourcePageState
  /** Undefined for a provider admins can't create, which has a view but no form. */
  definition: ProviderDefinition<OrgCreatableProviderType> | undefined
  connection?: OrgProviderConnection
}) => {
  if (connection && !page.isEditing) {
    return <OrgProviderConnectionView page={page} connection={connection} creatable={definition} />
  }
  return definition ? <OrgProviderConnectionForm page={page} definition={definition} connection={connection} /> : null
}
