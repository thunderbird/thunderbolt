/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { Trans, useLingui } from '@lingui/react/macro'
import { IconTile } from '@/components/settings/icon-tile'
import { SettingsNoResults } from '@/components/settings/settings-empty-state'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { PageCreateAction } from '@/components/ui/page-create-action'
import { ProviderConnectionIcon } from '@/settings/connections/provider-connection-icon'
import { ModelsList } from '@/settings/models/models-list'
import type { OrgModel } from '@shared/org-models'
import { StatusBadge } from '../../components/status-badge'
import { AdminPage } from '../../components/admin-page'
import { InlineError } from '../../components/inline-error'
import { ListErrorState } from '../../components/list-error-state'
import { ListSkeleton } from '../../components/list-skeleton'
import { ResourcePageDialogs } from '../../components/resource-page-dialogs'
import { OrgAddModelsPanel } from './org-add-models-panel'
import { OrgModelPanel } from './org-model-panel'
import { OrgModelPolicy } from './org-model-policy'
import { toModelsListRow } from './org-model-rows'
import { newOrgModelsId, useOrgModelsPageState } from './use-org-models-page-state'

/**
 * The models on the org's connections, on the member Models page's own list, add panel and edit
 * form. Members chat with them without seeing a key; here an admin adds, tests, edits, turns off
 * and removes them, and decides whether members may add their own. The built-in models are rows
 * like the rest.
 */
export const OrgModelsPage = () => {
  const { t } = useLingui()
  const {
    page,
    models,
    search,
    setSearch,
    matches,
    selected,
    isAdding,
    removingName,
    pickedModelId,
    defaultModelId,
    removeDescription,
    turnOffDescription,
    turningOffName,
    isTurningOff,
    toggle,
    cancelTurnOff,
    confirmTurnOff,
    setDefault,
    defaultModelError,
    remove,
  } = useOrgModelsPageState()
  const hasNoModels = models.list.data !== undefined && models.items.length === 0 && !search.trim()
  const isLoadFailed = Boolean(models.list.error) && !models.list.data
  const byId = new Map(models.items.map((model) => [model.id, model]))
  const subtitle = ({ connectionEnabled, connectionName }: OrgModel) =>
    !connectionName ? '' : connectionEnabled ? connectionName : t`${connectionName} · Connection off`

  const panel = isAdding ? (
    <OrgAddModelsPanel models={models.items} page={page} />
  ) : (
    selected && (
      <OrgModelPanel
        // A view remounts with each saved version, so a test result never outlives what it tested.
        key={`${selected.id}:${page.isEditing ? 'edit' : selected.updatedAt}`}
        page={page}
        model={selected}
        isDefault={selected.id === defaultModelId}
        isPicked={selected.id === pickedModelId}
        onSetDefault={() => setDefault(selected.id)}
      />
    )
  )

  return (
    <>
      {/* Only the search and create actions hide: the policy button must stay reachable. */}
      <AdminPage
        title={t`Models`}
        actionsClassName="gap-1"
        search={hasNoModels ? undefined : { placeholder: t`Search models`, onSearch: setSearch }}
        action={
          <>
            <OrgModelPolicy />
            {!hasNoModels && (
              <PageCreateAction label={t`New Model`} onClick={() => page.requestSelect(newOrgModelsId)} />
            )}
          </>
        }
        onClose={page.close}
        panel={panel}
      >
        {models.list.isPending && <ListSkeleton />}
        {isLoadFailed ? (
          <ListErrorState error={models.list.error} onRetry={() => void models.list.refetch()} />
        ) : (
          <>
            <InlineError error={models.list.error ?? models.update.error} />
            <InlineError error={defaultModelError} />
          </>
        )}
        {search.trim() && matches.length === 0 && models.items.length > 0 ? (
          <SettingsNoResults>
            <Trans>No matching models.</Trans>
          </SettingsNoResults>
        ) : (
          <ModelsList
            models={matches.map(toModelsListRow)}
            activeModelId={isAdding ? null : page.selectedId}
            onSelect={(id) => page.requestSelect(page.selectedId === id ? null : id)}
            onToggle={toggle}
            onAdd={() => page.requestSelect(newOrgModelsId)}
            onEdit={page.edit}
            onRemove={(removeId) => page.patch({ removeId })}
            renderBadge={(row) =>
              row.id === defaultModelId && (
                <StatusBadge tone="neutral">
                  <Trans>Default</Trans>
                </StatusBadge>
              )
            }
            renderLeading={(row) => {
              const model = byId.get(row.id)
              return (
                model?.provider && (
                  <IconTile>
                    <ProviderConnectionIcon provider={model.provider} />
                  </IconTile>
                )
              )
            }}
            getSubtitle={(row) => {
              const model = byId.get(row.id)
              return model ? subtitle(model) : ''
            }}
            getToggleLockedReason={(row) => {
              const model = byId.get(row.id)
              return model?.providerConnectionId && !model.connectionEnabled && !model.enabled
                ? t`Turn the connection on to turn this model on`
                : undefined
            }}
            showKeyWarning={false}
            emptyDescription={null}
            isLoaded={models.list.data !== undefined}
          />
        )}
      </AdminPage>
      <ResourcePageDialogs
        page={page}
        remove={{
          title: removingName ? t`Remove ${removingName}?` : t`Remove this model?`,
          description: removeDescription,
          confirmLabel: t`Remove`,
          onConfirm: remove,
        }}
      />
      <ConfirmActionDialog
        open={isTurningOff}
        title={turningOffName ? t`Turn off ${turningOffName}?` : t`Turn off this model?`}
        description={turnOffDescription}
        confirmLabel={t`Turn off`}
        onCancel={cancelTurnOff}
        onConfirm={confirmTurnOff}
      />
    </>
  )
}
