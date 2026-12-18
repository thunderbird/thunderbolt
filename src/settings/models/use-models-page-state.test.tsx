/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { seedConfigModels } from '@/test-utils/config-models'
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, mock } from 'bun:test'
import { useChatStore } from '@/chats/chat-store'
import { resetStore } from '@/test-utils/chat-store-mocks'
import { createModel, getAvailableModels } from '@/dal'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { getDb } from '@/db/database'
import { getClock } from '@/testing-library'
import { renderWithReactivity } from '@/test-utils/powersync-reactivity-test'
import { defaultModels } from '@shared/defaults/models'
import * as dal from '@/dal'
import { createRouteWrapper, InRoute } from '@/test-utils/route'
import { createTestProvider } from '@/test-utils/test-provider'
import { deleteProviderConnection, saveProviderConnection } from '@/dal/provider-connections'
import { addProviderModels } from '@/providers/models'
import { getModel, updateModel } from '@/dal/models'
import { useModelsPageState } from './use-models-page-state'

const MutationHarness = ({ id }: { id: string }) => {
  const page = useModelsPageState()
  return (
    <>
      <button onClick={() => page.toggleModel(id, false)}>disable</button>
      <button onClick={() => page.toggleModel(id, true)}>enable</button>
      <button onClick={() => page.submitEdit({ id, name: 'Edited', model: 'new-model', toolUsage: 0 })}>edit</button>
      <button onClick={() => page.requestDelete(id)}>delete</button>
      <button onClick={page.confirmDelete}>confirm</button>
      <button onClick={() => page.resetModel(id)}>reset</button>
    </>
  )
}

const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }))
    await getClock().runAllAsync()
  })
}

describe('model settings update active chat availability', () => {
  beforeAll(setupTestDatabase)
  afterAll(teardownTestDatabase)
  beforeEach(async () => {
    resetStore()
    await resetTestDatabase()
    await createModel(getDb(), {
      id: 'editable',
      name: 'Original',
      provider: 'openai',
      model: 'old-model',
      apiKey: 'old-key',
      enabled: 1,
    })
    useChatStore.getState().setModels(await getAvailableModels(getDb()))
  })
  afterEach(() => {
    cleanup()
    mock.restore()
    resetStore()
  })

  it('opens the detail of a model whose connection was removed instead of turning it on', async () => {
    const connectionId = await saveProviderConnection(getDb(), {
      provider: 'openai',
      name: 'Work account',
      authMethod: 'api_key',
      credentials: { apiKey: 'local-secret' },
    })
    const [modelId] = await addProviderModels(getDb(), connectionId, [{ id: 'work-model' }])
    await updateModel(getDb(), modelId, { enabled: 0 })
    await deleteProviderConnection(getDb(), connectionId)
    const { result } = renderHook(useModelsPageState, {
      wrapper: createRouteWrapper('/settings/models/*', createTestProvider()),
    })
    await act(async () => {
      await getClock().runAllAsync()
    })
    act(() => result.current.toggleModel(modelId, true))
    await act(async () => {
      await getClock().runAllAsync()
    })
    expect(result.current.panel).toEqual({ kind: 'detail', modelId })
    expect(await getModel(getDb(), modelId)).toMatchObject({ enabled: 0, connectionReady: false })
  })

  it.each(['success', 'failure'] as const)(
    'keeps the newly selected panel when an earlier edit settles with %s',
    async (outcome) => {
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const update = dal.updateModel
      spyOn(dal, 'updateModel').mockImplementationOnce(async (...args) => {
        started.resolve()
        await finish.promise
        if (outcome === 'failure') {
          throw new Error('Save failed')
        }
        return update(...args)
      })
      const { result } = renderHook(useModelsPageState, {
        wrapper: createRouteWrapper('/settings/models/*', createTestProvider()),
      })
      act(() => result.current.openEditPanel('editable'))
      act(() => {
        void result.current.submitEdit({ id: 'editable', name: 'Saved', model: 'old-model', toolUsage: 1 })
      })
      await started.promise
      act(() => result.current.selectActiveModel('another-model'))
      await act(async () => {
        finish.resolve()
        await getClock().runAllAsync()
      })
      expect(result.current.panel).toEqual({ kind: 'detail', modelId: 'another-model' })
      expect(result.current.mutationError).toBeNull()
      expect((await dal.getModel(getDb(), 'editable'))?.name).toBe(outcome === 'success' ? 'Saved' : 'Original')
    },
  )

  it.each(['success', 'failure'] as const)(
    'keeps a newer deletion confirmation when an earlier delete settles with %s',
    async (outcome) => {
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const remove = dal.deleteModel
      spyOn(dal, 'deleteModel').mockImplementationOnce(async (...args) => {
        started.resolve()
        await finish.promise
        if (outcome === 'failure') {
          throw new Error('Delete failed')
        }
        return remove(...args)
      })
      const { result } = renderHook(useModelsPageState, {
        wrapper: createRouteWrapper('/settings/models/*', createTestProvider()),
      })
      act(() => result.current.requestDelete('editable'))
      act(() => result.current.confirmDelete())
      await started.promise
      act(() => result.current.requestDelete('another-model'))
      await act(async () => {
        finish.resolve()
        await getClock().runAllAsync()
      })
      expect(result.current.deleteConfirmId).toBe('another-model')
      expect(result.current.mutationError).toBeNull()
      expect(Boolean(await dal.getModel(getDb(), 'editable'))).toBe(outcome === 'failure')
    },
  )

  it('removes disabled models immediately and restores them when enabled', async () => {
    renderWithReactivity(
      <InRoute path="/settings/models/*">
        <MutationHarness id="editable" />
      </InRoute>,
      { tables: ['models'] },
    )
    await click('disable')
    expect(useChatStore.getState().models).toEqual([])
    await click('enable')
    expect(useChatStore.getState().models.map((model) => model.id)).toEqual(['editable'])
  })

  it('refreshes model and tool preferences without changing provider credentials', async () => {
    renderWithReactivity(
      <InRoute path="/settings/models/*">
        <MutationHarness id="editable" />
      </InRoute>,
      { tables: ['models'] },
    )
    await click('edit')
    expect(useChatStore.getState().models[0]).toMatchObject({
      id: 'editable',
      name: 'Edited',
      model: 'new-model',
      apiKey: 'old-key',
      toolUsage: 0,
    })
  })

  it('does not log bound credentials from a failed edit query', async () => {
    renderWithReactivity(
      <InRoute path="/settings/models/*">
        <MutationHarness id="editable" />
      </InRoute>,
      { tables: ['models'] },
    )
    const consoleError = spyOn(console, 'error').mockImplementation(() => {})
    const transaction = spyOn(getDb(), 'transaction').mockImplementation(() => {
      throw new Error('Failed query: update models_secrets; params: new-key')
    })
    try {
      await click('edit')
      expect(consoleError).toHaveBeenCalledWith('Failed to save the model.')
      expect(JSON.stringify(consoleError.mock.calls)).not.toContain('new-key')
      expect(useChatStore.getState().models[0].apiKey).toBe('old-key')
    } finally {
      transaction.mockRestore()
      consoleError.mockRestore()
    }
  })

  it('removes soft-deleted models from active chat choices', async () => {
    renderWithReactivity(
      <InRoute path="/settings/models/*">
        <MutationHarness id="editable" />
      </InRoute>,
      { tables: ['models'] },
    )
    await click('delete')
    await click('confirm')
    expect(useChatStore.getState().models).toEqual([])
  })

  it('refreshes a reset default instead of retaining its edited credentials', async () => {
    const restoreConfig = seedConfigModels()
    const model = defaultModels[0]
    try {
      await createModel(getDb(), { ...model, name: 'Edited default', apiKey: 'stale-key' })
      useChatStore.getState().setModels(await getAvailableModels(getDb()))
      renderWithReactivity(
        <InRoute path="/settings/models/*">
          <MutationHarness id={model.id} />
        </InRoute>,
        { tables: ['models'] },
      )
      await click('reset')
      expect(useChatStore.getState().models.find((row) => row.id === model.id)).toMatchObject({
        name: model.name,
        model: model.model,
        apiKey: null,
      })
    } finally {
      restoreConfig()
    }
  })
})
