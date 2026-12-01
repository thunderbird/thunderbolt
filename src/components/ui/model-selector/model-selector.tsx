/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { isOrgModelId } from '@shared/org-model-id'
import { useLingui } from '@lingui/react/macro'
import type { I18n } from '@lingui/core'
import {
  SearchableMenu,
  searchableMenuRowClass,
  type SearchableMenuGroup,
  type SearchableMenuItem,
} from '@/components/ui/searchable-menu'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useHaptics } from '@/hooks/use-haptics'
import { useLocalProviders } from '@/hooks/use-local-providers'
import { cn } from '@/lib/utils'
import { isModelAvailable, matchesThreadConfidentiality, needsApiKey } from '@/settings/models/model-policy'
import { ModelProviderIcon, ModelProviderMark } from '@/settings/models/model-presentation'
import { useLocalSettingsStore } from '@/stores/local-settings-store'
import type { ChatThread } from '@/layout/sidebar/types'
import type { Model } from '@/types'
import { AlertTriangle, Check, ChevronDown, Plus } from 'lucide-react'
import { useCallback } from 'react'
import { flushSync } from 'react-dom'

export type ModelSelectorProps = {
  /** Show the model list directly inside a combined picker. */
  embedded?: boolean
  onClose?: () => void
  models: Model[]
  selectedModel: Model | null
  chatThread: ChatThread | null
  onModelChange: (modelId: string) => void
  onAddModels?: () => void
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  /** Trigger appearance. `pill` (default) is the rounded standalone style used
   *  in modals; `composer` matches the chat composer's ModeSelector (squared,
   *  borderless, hover-accent) so the two composer controls read as a pair. */
  variant?: 'pill' | 'composer'
}

type ModelItemData = {
  model: Model
  disabledByEncryption: boolean
}

const toMenuItem = (
  model: Model,
  isDisabled: boolean,
  disabledByEncryption: boolean,
): SearchableMenuItem<ModelItemData> => ({
  id: model.id,
  label: model.name,
  description: model.description || model.model,
  searchTerms: [model.model, model.vendor].filter(Boolean).join(' '),
  disabled: isDisabled,
  data: { model, disabledByEncryption },
})

const organizationLabel = msg`Organization`
const disabledStandardLabel = msg`Not available in private chats.`
const disabledConfidentialLabel = msg`Only available in private chats.`

export const categorizeModels = (
  models: Model[],
  chatThread: ModelSelectorProps['chatThread'],
  i18n: I18n,
  cloudUrl = useLocalSettingsStore.getState().cloudUrl,
): SearchableMenuGroup<ModelItemData>[] => {
  // Custom and built-in models share one group — the selector only splits by
  // confidentiality (available vs the greyed-out opposite-mode section below).
  // Org models come first, under their own header.
  const organization: SearchableMenuItem<ModelItemData>[] = []
  const available: SearchableMenuItem<ModelItemData>[] = []
  const disabledConfidential: SearchableMenuItem<ModelItemData>[] = []
  const disabledStandard: SearchableMenuItem<ModelItemData>[] = []

  for (const model of models) {
    if (!isModelAvailable(model, cloudUrl)) {
      continue
    }
    const isDisabledByEncryption = !matchesThreadConfidentiality(model, chatThread)
    const isDisabled = isDisabledByEncryption || needsApiKey(model)
    const item = toMenuItem(model, isDisabled, isDisabledByEncryption)

    if (isDisabledByEncryption) {
      if (model.isConfidential === 1) {
        disabledConfidential.push(item)
      } else {
        disabledStandard.push(item)
      }
    } else if (isOrgModelId(model.id)) {
      organization.push(item)
    } else {
      available.push(item)
    }
  }

  const groups: SearchableMenuGroup<ModelItemData>[] = []

  if (organization.length > 0) {
    groups.push({ id: 'organization', label: i18n._(organizationLabel), items: organization })
  }
  if (available.length > 0) {
    groups.push({ id: 'available', items: available })
  }
  // A chat is locked to its confidentiality mode, so the opposite-mode models
  // are shown greyed out with a header explaining why. Only one of these
  // buckets is ever non-empty for a given chat.
  if (disabledStandard.length > 0) {
    groups.push({
      id: 'standard-disabled',
      label: i18n._(disabledStandardLabel),
      items: disabledStandard,
    })
  }
  if (disabledConfidential.length > 0) {
    groups.push({
      id: 'confidential-disabled',
      label: i18n._(disabledConfidentialLabel),
      items: disabledConfidential,
    })
  }

  return groups
}

export const ModelSelector = ({
  embedded = false,
  onClose,
  models,
  selectedModel,
  chatThread,
  onModelChange,
  onAddModels,
  side,
  align,
  variant = 'pill',
}: ModelSelectorProps) => {
  const { t, i18n } = useLingui()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  const needsOwnModel = useLocalProviders()
  // Computed during render rather than memoized: `useLingui` returns the same
  // `i18n` singleton across a language switch, so an `i18n` dependency never
  // invalidates and the disabled-group labels would stay in the outgoing
  // locale until `models`/`chatThread` happened to change. Partitioning the
  // model list is cheap; see the Localization section in AGENTS.md.
  const groupedItems = categorizeModels(models, chatThread, i18n, needsOwnModel ? '' : cloudUrl)

  const renderTrigger = (selected: SearchableMenuItem<ModelItemData> | undefined, isOpen: boolean) => (
    <div
      data-testid="model-selector-trigger"
      className={cn(
        'flex min-w-0 items-center cursor-pointer transition-colors',
        variant === 'composer'
          ? cn(
              'gap-1.5 px-2 h-[var(--touch-height-control)] rounded-[var(--radius-control)] text-[length:var(--font-size-sm)]',
              isOpen ? 'bg-accent' : 'hover:bg-accent/50',
            )
          : cn(
              'gap-2 px-3 h-[var(--touch-height-sm)] rounded-full text-[length:var(--font-size-body)]',
              isOpen ? 'bg-secondary' : 'hover:bg-secondary/50',
            ),
      )}
    >
      {selected?.data?.model && <ModelProviderIcon model={selected.data.model} className="size-3.5" />}
      {selected?.data?.model && needsApiKey(selected.data.model) && (
        <AlertTriangle className="size-3.5 shrink-0 text-warning" />
      )}
      {/* Muted in both variants — trigger labels are chrome, not content.
          Truncates instead of wrapping when the composer gets narrow. */}
      <span className="min-w-0 truncate font-medium text-muted-foreground">{selected?.label ?? t`Select model`}</span>
      <ChevronDown
        className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-180')}
      />
    </div>
  )

  const renderItem = (item: SearchableMenuItem<ModelItemData>, isSelected: boolean) => {
    const model = item.data?.model
    // For an encryption-mismatch item the real blocker isn't a missing key, so
    // suppress the missing-key hint (the item is simply shown greyed out).
    const showMissingKeyHint = model ? needsApiKey(model) && !item.data?.disabledByEncryption : false

    const content = (
      <div
        className={cn(
          searchableMenuRowClass,
          'hover:bg-accent/50',
          embedded && 'text-foreground/80',
          isSelected && 'bg-accent',
          item.disabled && 'opacity-50 cursor-not-allowed',
        )}
      >
        <span className="truncate font-normal">{item.label}</span>
        {embedded && isSelected && <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand" />}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          {model && <ModelProviderMark model={model} />}
          {showMissingKeyHint && <AlertTriangle className="size-3.5 shrink-0 text-warning" />}
        </span>
      </div>
    )

    if (showMissingKeyHint) {
      return (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>{content}</TooltipTrigger>
            <TooltipContent side="right">{t`API key not configured`}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )
    }

    return content
  }

  const footerAction = onAddModels ? { label: t`Add Model`, onAction: onAddModels } : undefined

  const { triggerSelection } = useHaptics()
  const handleModelChange = useCallback(
    (id: string) => {
      triggerSelection()
      onModelChange(id)
    },
    [onModelChange, triggerSelection],
  )

  return (
    <>
      {embedded && (
        <div className="flex shrink-0 items-center justify-between pl-3 pr-4 pt-2 pb-1">
          <span className="text-[length:var(--font-size-xs)] font-medium text-muted-foreground">{t`Model`}</span>
          {onAddModels && (
            <span className="flex w-3.5 shrink-0 items-center justify-center">
              <button
                type="button"
                aria-label={t`Add Model`}
                title={t`Add Model`}
                className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full max-md:size-10 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => {
                  flushSync(() => onClose?.())
                  onAddModels()
                }}
              >
                <Plus aria-hidden="true" className="size-4" />
              </button>
            </span>
          )}
        </div>
      )}
      <SearchableMenu
        embedded={embedded}
        onOpenChange={(open) => {
          if (!open) {
            onClose?.()
          }
        }}
        items={groupedItems}
        value={selectedModel?.id}
        onValueChange={handleModelChange}
        searchable={groupedItems.reduce((count, group) => count + group.items.length, 0) > 10}
        searchPlaceholder={t`Search Models`}
        emptyMessage={t`No models found`}
        mobileTitle={t`Choose model`}
        mobileSide="bottom"
        trigger={renderTrigger}
        renderItem={renderItem}
        footerAction={embedded ? undefined : footerAction}
        contentClassName="max-md:bg-sidebar"
        width={240}
        maxHeight={embedded ? 220 : 340}
        side={side}
        align={align}
      />
    </>
  )
}
