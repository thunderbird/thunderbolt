/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { useEffect, useReducer, useRef, useTransition } from 'react'
import { useQuery } from '@powersync/tanstack-react-query'
import { toCompilableQuery } from '@powersync/drizzle-driver'
import { useQueryClient } from '@tanstack/react-query'
import type { MessageDescriptor } from '@lingui/core'
import { msg } from '@lingui/core/macro'
import { useLingui } from '@lingui/react/macro'
import { useDatabase } from '@/contexts'
import { useSettings } from '@/hooks/use-settings'
import { useCopyToClipboard } from '@/hooks/use-copy-to-clipboard'
import { savedMemoriesDefault } from '@/defaults/settings'
import { getAvailableModels, getModel, getModelProfile, updateSettings } from '@/dal'
import { useConfigStore } from '@/api/config-store'
import { saveMemoryDocument, MemoryConflictError } from '@/dal/memories'
import { compactMemories, MemoryCompactionError, type MemoryCompactionFailure } from '@/memory/compact'
import { getMemoryUsage, MemoryValidationError } from '@/memory/limits'
import { useProxyFetchGetter } from '@/lib/proxy-fetch-context'
import { createIdentityController, getIdentitySignal } from '@/lib/identity-lifetime'
import { i18n } from '@/i18n'
import { isModelReady } from '@/settings/models/model-policy'

/** Guidance for each way an action can fail, resolved when the failure is shown. */
const errorMessages = {
  conflict: msg`Memory changed while you were editing. Copy your changes, cancel, and edit the latest version.`,
  invalid: msg`Memory is too long. Shorten it before saving.`,
  unknown: msg`Could not update memory. Please try again.`,
  notShorter: msg`The model could not make memory shorter. You can edit it directly.`,
  tooLong: msg`The compacted memory was still over the limit, so memory was not changed. Use Edit to shorten it yourself.`,
  incomplete: msg`The model stopped before it finished. Try again or choose another model.`,
  timeout: msg`The model took too long to answer. Try again or choose another model.`,
  request: msg`The model request failed. Try again or choose another model.`,
} satisfies Record<MemoryCompactionFailure | 'conflict' | 'invalid' | 'unknown', MessageDescriptor>

type State = {
  edit: { before: string; draft: string } | null
  preview: { before: string; after: string } | null
  error: string | null
  compacting: boolean
}
const initialState: State = { edit: null, preview: null, error: null, compacting: false }

/** Keep explicit drafts and reviewed rewrites separate from the synced memory document. */
export const useMemorySettingsState = ({ initialEditContent }: { initialEditContent?: string } = {}) => {
  const { t } = useLingui()
  const db = useDatabase()
  const queryClient = useQueryClient()
  const getProxyFetch = useProxyFetchGetter()
  const { copy, isCopied } = useCopyToClipboard()
  const [state, patch] = useReducer((state: State, patch: Partial<State>) => ({ ...state, ...patch }), {
    ...initialState,
    edit: initialEditContent === undefined ? null : { before: initialEditContent, draft: initialEditContent },
  })
  const [saving, startTransition] = useTransition()
  const pending = saving || state.compacting
  const compaction = useRef<Pick<AbortController, 'abort'> | null>(null)
  const { memoryContent, memoryEnabled, memoryProvider, sessionHistoryEnabled, selectedModel } = useSettings({
    memory_content: '',
    memory_provider: 'builtin',
    memory_enabled: savedMemoriesDefault,
    session_history_enabled: false,
    selected_model: '',
  })
  // Leaving stops a model rewrite nobody will review; saves keep running so an edit is not lost. Compact
  // runs only while memory is on, so any change to that synced setting (another tab or device switching it
  // off mid-rewrite) withdraws consent to send memory and stops the rewrite too.
  useEffect(() => () => compaction.current?.abort(), [memoryEnabled.value])
  const { data: availableModels = [] } = useQuery({
    queryKey: ['models'],
    query: toCompilableQuery(getAvailableModels(db)),
  })
  const configDefaultModelId = useConfigStore((state) => state.config.defaults?.models?.defaultModelId)
  const models = availableModels.filter((model) => isModelReady(model))
  const model = selectedModel.isLoading
    ? undefined
    : (models.find(({ id }) => id === selectedModel.value) ??
      models.find(({ id }) => id === configDefaultModelId) ??
      models[0])
  const text = state.edit?.draft ?? memoryContent.value
  const usage = getMemoryUsage(text)
  const run = (action: (signal: AbortSignal) => Promise<void>, compacting = false) => {
    if (pending) {
      return
    }
    const controller = compacting ? createIdentityController() : undefined
    if (controller) {
      compaction.current = controller
    }
    const signal = controller?.signal ?? getIdentitySignal()
    patch({ error: null, compacting })
    const task = async () => {
      try {
        signal.throwIfAborted()
        await action(signal)
        signal.throwIfAborted()
        // Compact changes no setting, so a slow settings read must not hold its proposal back.
        if (!compacting) {
          await queryClient.invalidateQueries({ queryKey: ['settings'] })
        }
      } catch (error) {
        if (!signal.aborted) {
          if (error instanceof MemoryConflictError) {
            await queryClient.invalidateQueries({ queryKey: ['settings'] })
            if (signal.aborted) {
              return
            }
          }
          const failure =
            error instanceof MemoryCompactionError
              ? error.reason
              : error instanceof MemoryConflictError
                ? 'conflict'
                : error instanceof MemoryValidationError
                  ? 'invalid'
                  : 'unknown'
          patch({ error: i18n._(errorMessages[failure]) })
        }
      } finally {
        patch({ compacting: false })
      }
    }
    // React batches pending transitions with the router's navigation, so a model call inside one
    // would keep the user on this page until it finished, and the abort on unmount would come too late.
    if (compacting) {
      void task()
    } else {
      startTransition(task)
    }
  }
  return {
    ...state,
    text,
    content: memoryContent.value,
    model,
    usage,
    pending,
    isLoading: memoryContent.isLoading,
    isCopied,
    memoryEnabled,
    memoryProvider,
    sessionHistoryEnabled,
    patch,
    stopCompacting: () => compaction.current?.abort(),
    selectProvider: (provider: string) => run((signal) => memoryProvider.setValue(provider, { signal })),
    // Choosing here answers the "now on by default" notice, so it must not reappear after an off-then-on.
    toggleMemory: (enabled: boolean) =>
      run((signal) => updateSettings(db, { memory_enabled: enabled, memory_default_notice_seen: true }, { signal })),
    toggleHistory: (enabled: boolean) => run((signal) => sessionHistoryEnabled.setValue(enabled, { signal })),
    startEditing: () => patch({ edit: { before: memoryContent.value, draft: memoryContent.value }, error: null }),
    changeDraft: (draft: string) => {
      if (state.edit) {
        patch({ edit: { ...state.edit, draft } })
      }
    },
    cancel: () => patch({ edit: null, error: null }),
    copy: async () => {
      try {
        await copy(text)
      } catch {
        patch({ error: t`Could not copy memory. Select the text and copy it manually.` })
      }
    },
    save: () =>
      run(async (signal) => {
        if (!state.edit) {
          return
        }
        await saveMemoryDocument(db, state.edit.draft, { expectedContent: state.edit.before, signal })
        signal.throwIfAborted()
        patch({ edit: null })
      }),
    compact: () =>
      run(async (signal) => {
        const before = memoryContent.value
        const loadModel = async () => {
          const selected = model && (await getModel(db, model.id))
          if (!selected) {
            throw new Error('Choose an available model')
          }
          return { model: selected, profile: await getModelProfile(db, selected.id) }
        }
        const after = await compactMemories({ content: before, loadModel, getProxyFetch, signal })
        signal.throwIfAborted()
        patch({ preview: { before, after } })
      }, true),
    apply: () =>
      run(async (signal) => {
        if (!state.preview) {
          return
        }
        await saveMemoryDocument(db, state.preview.after, { expectedContent: state.preview.before, signal })
        signal.throwIfAborted()
        patch({ preview: null })
      }),
  }
}
