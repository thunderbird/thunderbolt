/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { Pencil, Star, Trash2 } from 'lucide-react'
import { Link } from 'react-router'
import { DetailDivider, DetailPanel } from '@/components/detail-panel'
import { DetailActionsMenu } from '@/components/settings/detail-actions-menu'
import { DetailField } from '@/components/settings/detail-field'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { useFormatters } from '@/i18n/use-formatters'
import { ConnectionTestSection } from '@/settings/models/connection-test-section'
import { EditModelFormView } from '@/settings/models/edit-model-form-view'
import type { OrgModel } from '@shared/org-models'
import { adminItemLink, type ResourcePageState } from '../../components/use-resource-page-state'
import { providerConnectionItemId } from '../org-connections/org-connection-ids'
import { orgModelVisibilityLabels } from './org-model-visibility-labels'
import { OrgModelPriceFields, OrgModelVisibilitySelect } from './org-model-extra-fields'
import { useOrgModelEditState } from './use-org-model-edit-state'
import { useOrgModelTest } from './use-org-model-test'
import { adminPaths } from '../../admin-paths'

/** A link that opens the model's connection on Connections; nothing for a model with none. */
const ConnectionLink = ({ model }: { model: OrgModel }) => {
  if (!model.providerConnectionId) {
    return null
  }
  const link = adminItemLink(adminPaths.connections, providerConnectionItemId(model.providerConnectionId))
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
const OrgModelView = ({
  page,
  model,
  isDefault,
  isPicked,
  onSetDefault,
}: {
  page: ResourcePageState
  model: OrgModel
  isDefault: boolean
  isPicked: boolean
  onSetDefault: () => void
}) => {
  const test = useOrgModelTest(model.providerConnectionId ?? '')
  const formatters = useFormatters()
  const { i18n } = useLingui()
  const isModelUsable = model.enabled && (model.providerConnectionId === null || model.connectionEnabled)
  return (
    <DetailPanel
      title={model.name}
      onClose={page.close}
      actions={
        <DetailActionsMenu>
          {!isPicked && (
            <DropdownMenuItem disabled={!isModelUsable} onClick={onSetDefault}>
              <Star />
              <Trans>Set as default</Trans>
            </DropdownMenuItem>
          )}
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
      <DetailField label={<Trans>Visibility</Trans>}>
        <p className="text-base leading-snug text-foreground">{i18n._(orgModelVisibilityLabels[model.visibility])}</p>
        {isDefault && model.visibility === 'members' && (
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>Signed-out visitors get a different default model.</Trans>
          </p>
        )}
      </DetailField>
      <DetailDivider />
      {model.prices && (
        <>
          <DetailField label={<Trans>Input price</Trans>}>
            <p className="text-base leading-snug text-foreground">{formatters.number(model.prices.input)}</p>
          </DetailField>
          <DetailField label={<Trans>Output price</Trans>}>
            <p className="text-base leading-snug text-foreground">{formatters.number(model.prices.output)}</p>
          </DetailField>
          {model.prices.cacheRead !== null && (
            <DetailField label={<Trans>Cache read price</Trans>}>
              <p className="text-base leading-snug text-foreground">{formatters.number(model.prices.cacheRead)}</p>
            </DetailField>
          )}
          <p className="text-[length:var(--font-size-sm)] text-muted-foreground">
            <Trans>USD per 1M tokens</Trans>
          </p>
          <DetailDivider />
        </>
      )}
      <ConnectionTestSection
        model={model.model}
        apiKey={undefined}
        canTest={model.providerConnectionId !== null}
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
        isModelLocked={editor.isModelLocked}
        extraFields={
          <>
            <OrgModelVisibilitySelect
              id="edit-model-visibility"
              value={editor.extras.visibility}
              onChange={editor.setVisibility}
              disabled={editor.isPending}
            />
            <OrgModelPriceFields
              idPrefix="edit-price"
              legend={t`Prices`}
              fields={editor.extras.prices}
              onChange={editor.setPrice}
              disabled={editor.isPending || !model.providerConnectionId}
            />
          </>
        }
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
export const OrgModelPanel = ({
  page,
  model,
  isDefault,
  isPicked,
  onSetDefault,
}: {
  page: ResourcePageState
  model: OrgModel
  isDefault: boolean
  isPicked: boolean
  onSetDefault: () => void
}) =>
  page.isEditing ? (
    <OrgModelEditor page={page} model={model} />
  ) : (
    <OrgModelView page={page} model={model} isDefault={isDefault} isPicked={isPicked} onSetDefault={onSetDefault} />
  )
