/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Pencil, Trash2 } from 'lucide-react'
import { Link } from 'react-router'
import { DetailDivider, DetailPanel } from '@/components/detail-panel'
import { DetailActionsMenu } from '@/components/settings/detail-actions-menu'
import { DetailField } from '@/components/settings/detail-field'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { ConnectionTestSection } from '@/settings/models/connection-test-section'
import { EditModelFormView } from '@/settings/models/edit-model-form-view'
import type { OrgModel } from '@shared/org-models'
import { adminItemLink, type ResourcePageState } from '../../components/use-resource-page-state'
import { providerConnectionItemId } from '../org-connections/org-connection-ids'
import { useOrgModelEditState } from './use-org-model-edit-state'
import { useOrgModelTest } from './use-org-model-test'

const connectionsPath = '/admin/thunderbolt/connections'

/** A link that opens the model's connection on Connections. */
const ConnectionLink = ({ model }: { model: OrgModel }) => {
  const link = adminItemLink(connectionsPath, providerConnectionItemId(model.providerConnectionId))
  return (
    <Link
      to={link.to}
      state={link.state}
      className="text-base leading-snug text-foreground underline underline-offset-4"
    >
      {model.connectionName}
    </Link>
  )
}

/** A saved model: its upstream id, connection and tool use, a test run on the server, and its actions. */
const OrgModelView = ({ page, model }: { page: ResourcePageState; model: OrgModel }) => {
  const test = useOrgModelTest(model.providerConnectionId)
  return (
    <DetailPanel
      title={model.name}
      onClose={page.close}
      actions={
        <DetailActionsMenu>
          <DropdownMenuItem onClick={() => page.edit(model.id)}>
            <Pencil />
            <Trans>Edit</Trans>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => page.patch({ removeId: model.id })}>
            <Trash2 />
            <Trans>Remove</Trans>
          </DropdownMenuItem>
        </DetailActionsMenu>
      }
    >
      <DetailField label={<Trans>Model</Trans>}>
        <p className="break-all text-base leading-snug text-foreground">{model.model}</p>
      </DetailField>
      <DetailDivider />
      <DetailField label={<Trans>Connection</Trans>}>
        <ConnectionLink model={model} />
        {!model.connectionEnabled && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Connection off</Trans>
          </p>
        )}
      </DetailField>
      <DetailDivider />
      <DetailField label={<Trans>Tools</Trans>}>
        <p className="text-base leading-snug text-foreground">
          {model.toolUsage ? <Trans>On</Trans> : <Trans>Off</Trans>}
        </p>
      </DetailField>
      <DetailDivider />
      <ConnectionTestSection
        model={model.model}
        apiKey={undefined}
        canTest
        connection={test.connection}
        onTest={() => test.run(model.model)}
      />
    </DetailPanel>
  )
}

/** The edit form of a saved model, on the member's form view; the key stays on the server. */
const OrgModelEditor = ({ page, model }: { page: ResourcePageState; model: OrgModel }) => {
  const { t } = useLingui()
  const editor = useOrgModelEditState({
    model,
    onSaved: () => page.select(model.id),
    onDirtyChange: (dirty) => page.patch({ dirty }),
  })
  return (
    <DetailPanel title={t`Edit Model`} onClose={page.close}>
      <EditModelFormView
        state={editor.state}
        test={{
          apiKey: undefined,
          canTest: Boolean(editor.state.watchedModel),
        }}
        connectionLink={<ConnectionLink model={model} />}
        showToolsSwitch
        onCancel={page.cancelEdit}
        onSubmit={editor.submit}
        isPending={editor.isPending}
        submitError={editor.submitError}
      />
    </DetailPanel>
  )
}

/** An org model's panel: the view, or the form that edits it. */
export const OrgModelPanel = ({ page, model }: { page: ResourcePageState; model: OrgModel }) =>
  page.isEditing ? <OrgModelEditor page={page} model={model} /> : <OrgModelView page={page} model={model} />
