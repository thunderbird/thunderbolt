/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { Trans, useLingui } from '@lingui/react/macro'
import { AlertTriangle, Cpu, Plus } from 'lucide-react'
import type { ReactNode } from 'react'

import { SettingsSectionLabel, SettingsSelectableRow } from '@/components/settings/settings-list'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { needsApiKey } from './model-policy'
import { PrivateBadge } from '@/components/ui/private-badge'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { Model } from '@/types'
import { useAppName } from '@/lib/branding-selectors'
import { OrganizationBadge } from '@/skills/organization-badge'
import { getProviderDisplay, ModelProviderIconTile } from './model-presentation'

/** The fields of a model on this device, which the default icon, subtitle and key warning read. */
type DeviceModelFields = Pick<Model, 'provider' | 'connectionName' | 'apiKey' | 'oauthProvider' | 'orgProvider'>

/**
 * What a row reads. A model on this device carries its device fields; the admin's org models carry
 * none and pass their own leading icon and subtitle.
 */
export type ModelsListRow = Pick<Model, 'id' | 'name' | 'model' | 'enabled' | 'isSystem' | 'isConfidential'> &
  (DeviceModelFields | { [Field in keyof DeviceModelFields]?: undefined })

const isDeviceRow = (row: ModelsListRow): row is ModelsListRow & DeviceModelFields => row.provider !== undefined

type ModelsListProps = {
  models: ModelsListRow[]
  activeModelId: string | null
  onSelect: (modelId: string) => void
  onToggle: (modelId: string, enabled: boolean) => void
  onEdit: (modelId: string) => void
  onRemove: (modelId: string) => void
  /** Offers adding a model from the empty state; without it, the empty state has no button. */
  onAdd?: () => void
  /** The row's leading icon; the model's provider tile by default. */
  renderLeading?: (row: ModelsListRow) => ReactNode
  /** The row's subtitle; the model's provider by default. */
  getSubtitle?: (row: ModelsListRow) => string
  /** Whether a row warns that its API key is missing. */
  showKeyWarning?: boolean
  /** The empty state's description; `null` shows none. */
  emptyDescription?: string | null
  /** False while the rows are loading or failed to load, so no empty state shows. */
  isLoaded?: boolean
  /** The organization's models, listed read-only after the member's own: no switch and no menu. */
  orgModels?: (ModelsListRow & DeviceModelFields)[]
}

/** Presentational list of configured models with enable toggles and the add affordance. The caller supplies the scroll body. */
export const ModelsList = ({
  models,
  activeModelId,
  onSelect,
  onToggle,
  onAdd,
  onEdit,
  onRemove,
  renderLeading,
  getSubtitle,
  showKeyWarning = true,
  emptyDescription,
  isLoaded = true,
  orgModels = [],
}: ModelsListProps) => {
  const { i18n, t } = useLingui()
  const appName = useAppName()

  return (
    <div className="flex flex-col gap-4">
      {models.map((model) => {
        const isEnabled = model.enabled === 1
        const modelName = model.name
        return (
          <SettingsSelectableRow
            key={model.id}
            contextMenu={
              model.isSystem === 1 ? {} : { onEdit: () => onEdit(model.id), onRemove: () => onRemove(model.id) }
            }
            onSelect={() => onSelect(model.id)}
            ariaLabel={t`Open ${modelName}`}
            isSelected={activeModelId === model.id}
            leading={
              renderLeading ? renderLeading(model) : isDeviceRow(model) && <ModelProviderIconTile model={model} />
            }
            title={
              <span className="flex min-w-0 items-center gap-2">
                {showKeyWarning && isDeviceRow(model) && needsApiKey(model) && (
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <AlertTriangle className="size-3.5 shrink-0 text-warning" />
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        <p>
                          <Trans>API key not configured</Trans>
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                )}
                <span className="truncate">{model.name}</span>
                {!!model.isConfidential && <PrivateBadge />}
              </span>
            }
            subtitle={
              getSubtitle ? getSubtitle(model) : isDeviceRow(model) ? getProviderDisplay(i18n, model, appName) : ''
            }
            trailing={
              <Switch
                checked={isEnabled}
                onCheckedChange={(checked) => onToggle(model.id, checked)}
                className="cursor-pointer"
                aria-label={isEnabled ? t`Disable ${modelName}` : t`Enable ${modelName}`}
              />
            }
          />
        )
      })}
      {orgModels.length > 0 && (
        <div className="mt-4 flex flex-col gap-2">
          <SettingsSectionLabel>
            <Trans>Organization</Trans>
          </SettingsSectionLabel>
          {orgModels.map((model) => {
            const modelName = model.name
            return (
              <SettingsSelectableRow
                key={model.id}
                onSelect={() => onSelect(model.id)}
                ariaLabel={t`Open ${modelName}`}
                isSelected={activeModelId === model.id}
                leading={<ModelProviderIconTile model={model} />}
                title={<span className="truncate">{model.name}</span>}
                subtitle={getProviderDisplay(i18n, model, appName)}
                trailingIcon={<OrganizationBadge />}
              />
            )
          })}
        </div>
      )}
      {isLoaded && models.length === 0 && orgModels.length === 0 && (
        <EmptyState
          icon={Cpu}
          title={t`No models yet`}
          description={
            emptyDescription === undefined ? t`Get started by adding your first AI model.` : emptyDescription
          }
          action={
            onAdd && (
              <Button size="sm" onClick={onAdd} variant="outline">
                <Plus />
                <Trans>Add Model</Trans>
              </Button>
            )
          }
        />
      )}
    </div>
  )
}
