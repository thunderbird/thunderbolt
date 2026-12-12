/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { KeyRound, SquarePen, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { DetailDivider, DetailPanel, DetailSectionTitle } from '@/components/detail-panel'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  ProviderConnectionFormView,
  ProviderConnectionTestControl,
} from '@/settings/connections/provider-connection-form'
import type { ProviderDefinition } from '@/providers/registry'
import { providerDisplayName } from '@/settings/connections/display'
import { ProviderConnectionSummary } from '@/settings/connections/provider-connection-summary'
import {
  orgConnectionTakesNoKey,
  type OrgCreatableProviderType,
  type OrgProviderConnection,
} from '@shared/org-connections'
import { adminQueryKeys } from '../../api/query-keys'
import { useAdminApi } from '../../api/use-admin-api'
import { LabelTooltip } from '../../components/form-field'
import { InlineError } from '../../components/inline-error'
import { type ItemAction, ItemActionsMenu } from '../../components/item-actions'
import type { ResourcePageState } from '../../components/use-resource-page-state'
import { newConnectionItemId, providerConnectionItemId } from './org-connection-ids'
import { providerTestMutationOutcome } from './org-connection-test-copy'
import { OrgDeploymentPipelines } from './org-deployment-pipelines'
import { getOrgProviderDefinition } from './org-provider-definitions'
import { useOrgDeploymentConnectionForm } from './use-org-deployment-connection-form'
import { useOrgProviderConnectionForm } from './use-org-provider-connection-form'

/**
 * What an admin can do to a connection, in its panel's ⋯ menu. Edit needs a provider admins can
 * create or a deployment connection, and Remove key one that may go without a key.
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
    ...(orgConnectionTakesNoKey(connection) && connection.credential.set
      ? [{ id: 'remove-key', label: <Trans>Remove key</Trans>, icon: KeyRound, onSelect: onRemoveKey }]
      : []),
    { id: 'remove', label: <Trans>Remove</Trans>, icon: Trash2, onSelect: () => page.patch({ removeId: itemId }) },
  ]
}

/** The key as the admin sees it, with when it changed: two replacements in one millisecond still differ by suffix. */
const keyRevision = (connection: OrgProviderConnection) => JSON.stringify([connection.updatedAt, connection.credential])

/** The key's line: its last 4, that one is set when it is too short to show them, or that it has none. */
const KeyStatus = ({ credential }: { credential: OrgProviderConnection['credential'] }) => {
  if (!credential.set) {
    return <Trans>No key</Trans>
  }
  return credential.last4 === null ? <Trans>Key set</Trans> : <Trans>Key ending in ••••{credential.last4}</Trans>
}

/**
 * Where a connection's key goes. The Tinfoil proxy also sends it to the enclave Tinfoil assigns each request, on a
 * `tinfoil.sh` host.
 */
const KeyHelp = ({ provider }: { provider: OrgProviderConnection['provider'] }) =>
  provider === 'tinfoil' ? (
    <Trans>
      Stored on the server and sent to this URL and to the Tinfoil enclave it assigns. Members never see it.
    </Trans>
  ) : (
    <Trans>Stored on the server and sent only to this URL. Members never see it.</Trans>
  )

/** The edit form's placeholder for the key it keeps, which matches the panel's line. */
const useStoredKeyLabel = (credential: OrgProviderConnection['credential'] | undefined) => {
  const { t } = useLingui()
  if (!credential) {
    return undefined
  }
  if (!credential.set) {
    return t`No key`
  }
  return credential.last4 === null ? t`Key set` : t`Key ending in ••••${credential.last4}`
}

/** A test with the stored key. Keyed by the connection's revision where it is used, so a result never outlives the row it described. */
const OrgConnectionTest = ({
  connection,
  provider,
}: {
  connection: OrgProviderConnection
  provider: OrgCreatableProviderType
}) => {
  const { i18n } = useLingui()
  const api = useAdminApi()
  const test = useMutation({
    mutationFn: () => api.orgConnections.test({ provider, connectionId: connection.id }),
  })
  const outcome = providerTestMutationOutcome(i18n, test, connection.provider === 'custom')
  return (
    <ProviderConnectionTestControl test={{ run: () => test.mutate(), isTesting: test.isPending, result: outcome }} />
  )
}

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
  const { t } = useLingui()
  const api = useAdminApi()
  const queryClient = useQueryClient()
  // The revision the confirm was opened on: a newer one (a replaced key) closes it, so it never clears that key.
  const [removeKeyRevision, setRemoveKeyRevision] = useState<string | null>(null)
  const isRemovingKey = removeKeyRevision === keyRevision(connection)
  const definition = getOrgProviderDefinition(connection.provider)
  const removeKey = useMutation({
    mutationFn: () => api.orgConnections.update(connection.id, { apiKey: null }),
    onSuccess: async () => {
      setRemoveKeyRevision(null)
      await queryClient.invalidateQueries({ queryKey: adminQueryKeys.orgConnections.all })
    },
  })
  const isDeployment = connection.origin === 'deployment'

  return (
    <DetailPanel
      // No subtitle: the summary under the header names the provider, as on the member's panel.
      title={connection.name}
      actions={
        <ItemActionsMenu
          actions={orgProviderConnectionActions(page, connection, {
            isEditable: Boolean(creatable) || isDeployment,
            onRemoveKey: () => {
              removeKey.reset()
              setRemoveKeyRevision(keyRevision(connection))
            },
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
            <KeyHelp provider={connection.provider} />
            {isDeployment && (
              <span className="mt-1 block">
                <Trans>Provided by your deployment. Its environment variable is no longer read.</Trans>
              </span>
            )}
          </LabelTooltip>
        </div>
        <p className="text-base leading-snug text-foreground">
          <KeyStatus credential={connection.credential} />
        </p>
      </section>
      {creatable && (
        <div className="flex shrink-0 flex-col gap-2">
          <OrgConnectionTest key={connection.updatedAt} connection={connection} provider={creatable.id} />
        </div>
      )}
      {isDeployment && connection.provider === 'haystack' && <OrgDeploymentPipelines />}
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
          setRemoveKeyRevision(null)
        }}
        onConfirm={() => {
          // A closing confirm stays clickable through its exit animation.
          if (isRemovingKey) {
            removeKey.mutate()
          }
        }}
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
  const storedKeyLabel = useStoredKeyLabel(connection?.credential)
  return (
    <DetailPanel title={connection ? t`Edit Connection` : providerDisplayName(i18n, definition)} onClose={page.close}>
      <ProviderConnectionFormView
        state={state}
        connection={connection}
        onCancel={connection ? page.cancelEdit : page.close}
        onBack={connection ? undefined : () => page.requestSelect(newConnectionItemId)}
        submitLabel={<Trans>Save connection</Trans>}
        credentialHelp={<KeyHelp provider={definition.id} />}
        storedKeyLabel={storedKeyLabel}
        test={test}
      />
    </DetailPanel>
  )
}

/** The edit form of a deployment connection: a read-only name and workspace, its URL where the env gave one, and its key. */
const OrgDeploymentConnectionForm = ({
  page,
  connection,
}: {
  page: ResourcePageState
  connection: OrgProviderConnection
}) => {
  const { state, test } = useOrgDeploymentConnectionForm({
    connection,
    onSaved: (id) => page.select(providerConnectionItemId(id)),
    onDirty: () => page.patch({ dirty: true }),
  })
  const { t } = useLingui()
  const storedKeyLabel = useStoredKeyLabel(connection.credential)
  const workspace = 'workspace' in connection.config ? connection.config.workspace : undefined
  return (
    <DetailPanel title={t`Edit Connection`} onClose={page.close}>
      <div className="flex flex-col gap-2">
        <Label htmlFor="deployment-connection-name">
          <Trans>Name</Trans>
        </Label>
        <Input id="deployment-connection-name" value={connection.name} readOnly disabled />
      </div>
      {workspace !== undefined && (
        <div className="flex flex-col gap-2">
          <Label htmlFor="deployment-connection-workspace">
            <Trans>Workspace</Trans>
          </Label>
          <Input id="deployment-connection-workspace" value={workspace} readOnly disabled />
        </div>
      )}
      <ProviderConnectionFormView
        state={state}
        connection={connection}
        onCancel={page.cancelEdit}
        hideName
        credentialHelp={<KeyHelp provider={connection.provider} />}
        storedKeyLabel={storedKeyLabel}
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
  if (connection?.origin === 'deployment') {
    return <OrgDeploymentConnectionForm page={page} connection={connection} />
  }
  return definition ? <OrgProviderConnectionForm page={page} definition={definition} connection={connection} /> : null
}
