/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { Trans, useLingui } from '@lingui/react/macro'
import { AlertTriangle } from 'lucide-react'
import { Link } from 'react-router'

import { DetailDivider, DetailPanel } from '@/components/detail-panel'
import { ModificationIndicator } from '@/components/modification-indicator'
import { DetailActionsMenu, DetailEditDeleteMenuItems } from '@/components/settings/detail-actions-menu'
import { DetailField } from '@/components/settings/detail-field'
import { needsApiKey } from './model-policy'
import { PrivateBadge } from '@/components/ui/private-badge'
import { isModelModified } from '@/defaults/utils'
import type { Model } from '@/types'
import { useAppName } from '@/lib/branding-selectors'
import { OrganizationBadge } from '@/skills/organization-badge'
import { getProviderDisplay, ModelProviderIconTile } from './model-presentation'

/** Copy shown in the actions menu for built-in models. Exported for unit tests. */
export const systemModelMenuMessage = msg`Built-in models can't be edited or removed`

type ModelDetailProps = {
  model: Model
  onEdit: () => void
  onDelete: () => void
  onReset: () => void
  onClose: () => void
  /** An organization's model: no ⋯ menu, model id, connection or customization, just a notice. */
  readOnly?: boolean
}

/** Read-only detail panel for one model: provider identity, config fields, and the ⋯ actions menu. */
export const ModelDetail = ({ model, onEdit, onDelete, onReset, onClose, readOnly = false }: ModelDetailProps) => {
  const { i18n, t } = useLingui()
  const appName = useAppName()

  if (readOnly) {
    return (
      <DetailPanel
        icon={<ModelProviderIconTile model={model} />}
        title={model.name}
        subtitle={getProviderDisplay(i18n, model, appName)}
        actions={<OrganizationBadge />}
        onClose={onClose}
      >
        <p className="text-sm text-muted-foreground">
          <Trans>Managed by your organization</Trans>
        </p>
      </DetailPanel>
    )
  }

  return (
    <DetailPanel
      icon={<ModelProviderIconTile model={model} />}
      title={model.name}
      subtitle={getProviderDisplay(i18n, model, appName)}
      actions={
        <DetailActionsMenu>
          {model.isSystem === 1 ? (
            <div className="px-2 py-1.5 text-[length:var(--font-size-sm)] text-muted-foreground">
              {i18n._(systemModelMenuMessage)}
            </div>
          ) : (
            <DetailEditDeleteMenuItems onEdit={onEdit} onDelete={onDelete} />
          )}
        </DetailActionsMenu>
      }
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <DetailField label={t`Model`}>
          <p className="truncate text-base text-foreground">{model.model}</p>
        </DetailField>
        {model.providerConnectionId && (
          <DetailField label={t`Connection`}>
            <Link
              to="/settings/connections"
              state={{ providerConnectionId: model.providerConnectionId }}
              className="text-sm underline underline-offset-4"
            >
              {model.connectionName ?? t`Manage connection`}
            </Link>
            {model.connectionReady === false && (
              <p className="mt-1 text-sm text-muted-foreground">
                <Trans>Connection unavailable on this device.</Trans>
              </p>
            )}
          </DetailField>
        )}
        {!model.providerConnectionId && model.url && (
          <DetailField label={t`URL`}>
            <p className="truncate text-base text-foreground">{model.url}</p>
          </DetailField>
        )}
        {!!model.isConfidential && (
          <DetailField label={t`Privacy`}>
            <div>
              <PrivateBadge />
            </div>
          </DetailField>
        )}
      </div>

      {!model.providerConnectionId && needsApiKey(model) && (
        <>
          <DetailDivider />
          <div className="flex items-center gap-2 text-sm text-warning">
            <AlertTriangle className="size-4 shrink-0" />
            <Trans>API key not configured</Trans>
          </div>
        </>
      )}

      {isModelModified(model) && (
        <>
          <DetailDivider />
          <ModificationIndicator
            hasModifications
            onReset={onReset}
            customMessage={t`You've customized this model.`}
            ariaLabel={t`Modified model`}
            requireConfirmation={false}
          >
            <Trans>Customized model</Trans>
          </ModificationIndicator>
        </>
      )}
    </DetailPanel>
  )
}
