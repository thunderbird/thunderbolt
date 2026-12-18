/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { act, fireEvent, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { Link, Route, Routes } from 'react-router'
import { defaultModelId, defaultModels } from '@shared/defaults/models'
import { useConfigStore } from '@/api/config-store'
import { getClock } from '@/testing-library'
import { resetTestDatabase, setupTestDatabase, teardownTestDatabase } from '@/dal/test-utils'
import { eq } from 'drizzle-orm'
import { getDb } from '@/db/database'
import { settingsTable } from '@/db/tables'
import { getMemoryDocument, saveMemoryDocument } from '@/dal/memories'
import * as memories from '@/dal/memories'
import { QueryClient } from '@tanstack/react-query'
import { createModel, createMcpServer, getSettings, updateSettings } from '@/dal'
import * as dal from '@/dal'
import { ExternalLinkDialogProvider } from '@/components/chat/markdown-utils'
import { HttpClientProvider } from '@/contexts'
import { CreateItemProvider } from '@/components/create-item/context'
import { CreateItemHost } from '@/components/create-item/create-item-host'
import { createMockHttpClient } from '@/test-utils/http-client'
import { MCPProvider } from '@/lib/mcp-provider'
import { invalidateIdentityLifetime } from '@/lib/identity-lifetime'
import { renderWithReactivity, waitForElement } from '@/test-utils/powersync-reactivity-test'
import * as compaction from '@/memory/compact'
import { maxMemoryBytes } from '@/memory/limits'
import MemorySettingsPage from './index'

beforeAll(setupTestDatabase)
afterAll(teardownTestDatabase)
beforeEach(async () => {
  await resetTestDatabase()
  // Most tests start from an account that turned Saved memories off; a missing value means on.
  await updateSettings(getDb(), { memory_enabled: false })
})
const flush = () =>
  act(async () => {
    await getClock().runAllAsync()
  })
const ConnectionsWrapper = ({ children }: { children: ReactNode }) => (
  <HttpClientProvider httpClient={createMockHttpClient()}>
    <MCPProvider>
      <CreateItemProvider>
        <ExternalLinkDialogProvider>{children}</ExternalLinkDialogProvider>
      </CreateItemProvider>
    </MCPProvider>
  </HttpClientProvider>
)
const memoryScreen = (
  <>
    <MemorySettingsPage />
    <CreateItemHost />
  </>
)
// The page reads its item page (`built-in`) from the `memory/*` route's splat, as in the app.
const memoryRoutes = (
  <Routes>
    <Route path="/settings/memory/*" element={memoryScreen} />
  </Routes>
)
const mount = (screen = memoryRoutes) =>
  renderWithReactivity(screen, {
    route: '/settings/memory',
    tables: ['settings', 'models', 'mcp_servers', 'mcp_secrets'],
    wrapper: ConnectionsWrapper,
  })
const seed = (content: string) => saveMemoryDocument(getDb(), content, { expectedContent: '' })
const editor = () => screen.getByRole('textbox', { name: 'Memory text' })
const document = () => screen.getByRole('document', { name: 'Memory text' })
const panel = () => screen.getByRole('heading', { name: 'Built-in memory' }).closest('section')!
const panelButton = (name: string) => within(panel()).getByRole('button', { name })
/** Open built-in memory's page in its editor, from the page's More menu or the list's Edit button. */
const startEditing = async () => {
  const openPanel = screen.queryByRole('heading', { name: 'Built-in memory' })
  if (openPanel) {
    fireEvent.pointerDown(panelButton('More'), { button: 0 })
    fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Edit' })))
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
  }
  await waitForElement(() => screen.queryByRole('textbox', { name: 'Memory text' }))
  await flush()
}
const viewMemory = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'View full memory' }))
  await waitForElement(() => screen.queryByRole('document', { name: 'Memory text' }))
  await flush()
}
const closeMemory = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Back to Memory' }))
  await flush()
  expect(screen.queryByRole('heading', { name: 'Built-in memory' })).toBeNull()
}
/** Another tab or a synced device writes Saved memories; this page only sees the store change. */
const setMemoryElsewhere = async (triggerChange: (tables: string[]) => void, enabled: boolean) => {
  await updateSettings(getDb(), { memory_enabled: enabled })
  triggerChange(['settings'])
  await flush()
}
/** Exercise consent before controls that are intentionally disabled for existing users. */
const enableMemory = async () => {
  fireEvent.click(screen.getByRole('switch', { name: 'Saved memories' }))
  await flush()
}

describe('Memory settings document', () => {
  it('shows Saved memories on, and earlier chats off, when no value is stored', async () => {
    await getDb().delete(settingsTable).where(eq(settingsTable.key, 'memory_enabled'))
    mount()
    await flush()
    expect(screen.getByRole('switch', { name: 'Saved memories' })).toBeChecked()
    expect(screen.getByRole('switch', { name: 'Reference earlier chats' })).not.toBeChecked()
    expect(screen.getByRole('radio', { name: 'Built-in' })).toBeEnabled()
  })

  it('starts read-only with consent off, saves a multiline document, and copies the visible block', async () => {
    const copy = spyOn(navigator.clipboard, 'writeText').mockResolvedValue()
    try {
      mount()
      await flush()
      expect(screen.getByRole('switch', { name: 'Saved memories' })).not.toBeChecked()
      expect(screen.getByRole('switch', { name: 'Reference earlier chats' })).not.toBeChecked()
      expect(screen.queryByRole('textbox', { name: 'Memory text' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
      expect(screen.queryByRole('combobox')).toBeNull()
      expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Add connection' })).toBeDisabled()
      expect(screen.getByRole('radio', { name: 'Built-in' })).toBeDisabled()
      await enableMemory()
      await startEditing()
      expect(panelButton('More')).toBeVisible()
      const content =
        '# Preferences\n\n- Use Celsius unless I ask for Fahrenheit.\n\n' + 'A long freeform paragraph. '.repeat(15)
      fireEvent.change(editor(), { target: { value: content } })
      expect(editor()).not.toHaveAttribute('readonly')
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await flush()
      expect((await getMemoryDocument(getDb())).content).toBe(content)
      expect(within(document()).getByRole('heading', { name: 'Preferences' })).toBeVisible()
      expect(within(document()).getByRole('listitem')).toHaveTextContent('Use Celsius unless I ask for Fahrenheit.')
      expect(screen.queryByRole('textbox')).toBeNull()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Copy' })))
      expect(copy).toHaveBeenCalledWith(content)
      expect(screen.getByRole('button', { name: 'Copied' }).textContent).toBe('')
      expect(screen.getByRole('button', { name: 'Copied' })).toBeVisible()
    } finally {
      copy.mockRestore()
    }
  })

  it('discards canceled edits and permits clearing the document', async () => {
    await seed('I prefer concise answers.')
    mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'Uncommitted change' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document()).toHaveTextContent('I prefer concise answers.')
    expect(screen.queryByRole('textbox')).toBeNull()
    await startEditing()
    fireEvent.change(editor(), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()
    expect((await getMemoryDocument(getDb())).content).toBe('')
    expect(document()).toHaveTextContent('No memory yet.')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('opens a read-only aside from the preview and discards drafts when it closes', async () => {
    await seed('Original saved memory')
    mount()
    await flush()
    await enableMemory()
    expect(screen.queryByRole('document')).toBeNull()
    await viewMemory()
    expect(document()).toHaveTextContent('Original saved memory')
    expect(screen.queryByRole('textbox')).toBeNull()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'Discard on close' } })
    await closeMemory()
    expect(screen.queryByRole('document')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect((await getMemoryDocument(getDb())).content).toBe('Original saved memory')
    await startEditing()
    expect(editor()).toHaveValue('Original saved memory')
  })

  it('protects a newer synced document while retaining a stale local draft', async () => {
    await seed('Original memory')
    mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'My unsaved edit' } })
    await saveMemoryDocument(getDb(), 'A concurrent edit', { expectedContent: 'Original memory' })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()
    expect((await getMemoryDocument(getDb())).content).toBe('A concurrent edit')
    expect(editor()).toHaveValue('My unsaved edit')
    expect(screen.getByRole('alert')).toHaveTextContent('Memory changed while you were editing')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(document()).toHaveTextContent('A concurrent edit')
  })

  it('edits through the More menu, counts bytes, and restores the read-only menu after Cancel', async () => {
    await seed('e\u0301👨‍👩‍👧‍👦')
    mount()
    await flush()
    await enableMemory()
    await viewMemory()
    expect(screen.getByText('28 bytes of 6 KiB')).toBeVisible()
    expect(within(panel()).queryByRole('button', { name: 'Edit' })).toBeNull()
    expect(within(panel()).queryByRole('button', { name: 'Save' })).toBeNull()
    fireEvent.pointerDown(panelButton('More'), { button: 0 })
    const editAction = await waitForElement(() => screen.queryByRole('menuitem', { name: 'Edit' }))
    expect(editAction).toBeVisible()
    fireEvent.click(editAction)
    await waitForElement(() => screen.queryByRole('textbox', { name: 'Memory text' }))
    await flush()
    const footer = panelButton('Save').closest('[data-slot="form-footer"]')
    expect(footer).not.toBeNull()
    expect(footer).toContainElement(panelButton('Cancel'))
    expect(panelButton('More')).toBeVisible()
    expect(within(panel()).queryByRole('button', { name: 'Compact' })).toBeNull()
    fireEvent.change(editor(), { target: { value: 'a' } })
    expect(screen.getByText('1 byte of 6 KiB')).toBeVisible()
    fireEvent.click(panelButton('Cancel'))
    await flush()
    expect(document()).toHaveTextContent('e\u0301👨‍👩‍👧‍👦')
    expect(panelButton('More')).toBeVisible()
    expect(within(panel()).queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.getByText('28 bytes of 6 KiB')).toBeVisible()
  })

  it('blocks saving when escaping a draft takes too much space', async () => {
    mount()
    await flush()
    await enableMemory()
    await startEditing()
    const length = maxMemoryBytes / 2
    fireEvent.change(editor(), { target: { value: '<'.repeat(length) } })
    expect(screen.getByText(`${length.toLocaleString('en-US')} bytes of 6 KiB`)).toHaveClass('text-destructive')
    expect(panelButton('Save')).toBeDisabled()
    expect(within(panel()).getByRole('status')).toHaveTextContent('Characters like angle brackets take extra space.')
    fireEvent.change(editor(), { target: { value: 'a'.repeat(length) } })
    expect(panelButton('Save')).toBeEnabled()
  })

  it('selects only one provider, preserves built-in text, and retains the choice while disabled', async () => {
    await seed('Keep my built-in memory')
    await createMcpServer(getDb(), {
      id: 'external-memory',
      name: 'My Mem0',
      url: 'https://mcp.mem0.ai/mcp',
      type: 'http',
      enabled: 0,
    })
    mount()
    await flush()
    await enableMemory()
    expect(screen.getByRole('radio', { name: 'Built-in' })).toBeChecked()
    fireEvent.click(screen.getByRole('radio', { name: 'My Mem0' }))
    await flush()
    expect(screen.getByRole('radio', { name: 'My Mem0' })).toBeChecked()
    expect(screen.getByRole('radio', { name: 'Built-in' })).not.toBeChecked()
    expect(screen.queryByRole('document')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Compact' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Connect and enable this provider')
    expect((await getSettings(getDb(), { memory_provider: 'builtin' })).memoryProvider).toBe(
      'mcp:https://mcp.mem0.ai/mcp',
    )
    fireEvent.click(screen.getByRole('switch', { name: 'Saved memories' }))
    await flush()
    expect(screen.getByRole('radio', { name: 'My Mem0' })).toBeDisabled()
    expect(screen.getByRole('radio', { name: 'My Mem0' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Manage My Mem0' })).toBeDisabled()
    fireEvent.click(screen.getByRole('switch', { name: 'Saved memories' }))
    await flush()
    expect(screen.getByRole('radio', { name: 'My Mem0' })).toBeChecked()
    expect((await getMemoryDocument(getDb())).content).toBe('Keep my built-in memory')
    fireEvent.click(screen.getByRole('radio', { name: 'Built-in' }))
    await flush()
    await viewMemory()
    expect(document()).toHaveTextContent('Keep my built-in memory')
  })

  it('keeps an open draft reachable when another device switches providers', async () => {
    await seed('Original built-in memory')
    const { triggerChange } = mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'Unsaved local draft' } })
    await updateSettings(getDb(), { memory_provider: 'mcp:https://api.getzep.com/mcp' })
    triggerChange(['settings'])
    await flush()
    expect(editor()).toHaveValue('Unsaved local draft')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(document()).toHaveTextContent('Original built-in memory')
    await closeMemory()
    expect(screen.getByRole('radio', { name: 'Built-in' })).toBeEnabled()
    expect(screen.getByRole('radio', { name: 'Built-in' })).not.toBeChecked()
    expect((await getMemoryDocument(getDb())).content).toBe('Original built-in memory')
  })

  it('keeps unavailable selection explicit instead of falling back to built-in', async () => {
    await seed('Do not use as a fallback')
    await updateSettings(getDb(), { memory_provider: 'removed-provider' })
    mount()
    await flush()
    expect(screen.getByRole('radio', { name: 'Built-in' })).not.toBeChecked()
    expect(screen.queryByRole('document')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent(
      'The selected provider is not connected on this device. Add it with + to use memory here.',
    )
    expect((await getSettings(getDb(), { memory_provider: 'builtin' })).memoryProvider).toBe('removed-provider')
  })

  it('bounds the whole document in UTF-8 bytes', async () => {
    mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: '界'.repeat(2049) } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('Memory is too long')
    expect((await getMemoryDocument(getDb())).content).toBe('')
  })

  it.each([
    { repeats: 300, message: 'Memory is over the limit. Use Compact or Edit to shorten it.' },
    // Over the 24 KiB Compact input bound, so only Edit can shorten it.
    { repeats: 1100, message: 'Memory is over the limit. Use Edit to shorten it.' },
  ])('points an oversized memory to the tools that can shorten it ($repeats lines)', async ({ repeats, message }) => {
    // An import stores memory without the save-time size check.
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), {
      memory_content: 'Allergic to penicillin. '.repeat(repeats),
      selected_model: 'rewrite',
    })
    mount()
    await flush()
    await enableMemory()
    await viewMemory()
    expect(within(panel()).getByRole('status')).toHaveTextContent(message)
    expect(within(panel()).queryByText('Memory is too long. Shorten it before saving.')).toBeNull()
  })

  it('names no disabled tool when memory is turned off while an oversized memory is open', async () => {
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { memory_content: 'Allergic to penicillin. '.repeat(300), selected_model: 'rewrite' })
    const { triggerChange } = mount()
    await flush()
    await enableMemory()
    await viewMemory()
    // Turning memory off (from another tab or device: the page covers the switch) disables Edit and Compact.
    await setMemoryElsewhere(triggerChange, false)
    expect(within(panel()).getByRole('status').textContent).toBe('Memory is over the limit.')
  })

  it('keeps the document when memory is disabled and toggles history independently', async () => {
    await seed('Keep this document')
    mount()
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Saved memories' }))
    await flush()
    // The switch also answers the one-time "now on by default" notice.
    expect(await getSettings(getDb(), { memory_enabled: false, memory_default_notice_seen: false })).toEqual({
      memoryEnabled: true,
      memoryDefaultNoticeSeen: true,
    })
    expect(screen.getByRole('switch', { name: 'Reference earlier chats' })).not.toBeChecked()
    fireEvent.click(screen.getByRole('switch', { name: 'Saved memories' }))
    await flush()
    expect((await getMemoryDocument(getDb())).content).toBe('Keep this document')
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'View full memory' })).toBeDisabled()
    expect(screen.getByRole('switch', { name: 'Reference earlier chats' })).toBeEnabled()
  })

  it('disables document controls without losing an open draft when memory is turned off elsewhere', async () => {
    await seed('Saved before disabling')
    const { triggerChange } = mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'Keep this unfinished draft' } })
    await setMemoryElsewhere(triggerChange, false)
    expect(editor()).toHaveValue('Keep this unfinished draft')
    expect(editor()).toBeDisabled()
    for (const name of ['Save', 'Cancel', 'Copy']) {
      expect(screen.getByRole('button', { name })).toBeDisabled()
    }
    expect((await getMemoryDocument(getDb())).content).toBe('Saved before disabling')
    await setMemoryElsewhere(triggerChange, true)
    expect(editor()).toBeEnabled()
    expect(editor()).toHaveValue('Keep this unfinished draft')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await flush()
    expect((await getMemoryDocument(getDb())).content).toBe('Keep this unfinished draft')
  })

  it.each([
    { label: 'Saved memories', key: 'memory_enabled' },
    { label: 'Reference earlier chats', key: 'session_history_enabled' },
  ])('cancels a queued $label toggle after an account change', async ({ label, key }) => {
    mount()
    await flush()
    const pending = Promise.withResolvers<void>()
    const persist = dal.updateSettings
    const write = spyOn(dal, 'updateSettings').mockImplementationOnce(async (...args) => {
      await pending.promise
      await persist(...args)
    })
    try {
      fireEvent.click(screen.getByRole('switch', { name: label }))
      await flush()
      expect(write).toHaveBeenCalledTimes(1)
      invalidateIdentityLifetime()
      pending.resolve()
      await flush()
      expect(await getSettings(getDb(), { [key]: false }, { camelCase: false })).toEqual({ [key]: false })
      expect(screen.queryByRole('alert')).toBeNull()
      fireEvent.click(screen.getByRole('switch', { name: label }))
      await flush()
      expect(await getSettings(getDb(), { [key]: false }, { camelCase: false })).toEqual({ [key]: true })
    } finally {
      pending.resolve()
      write.mockRestore()
    }
  })

  it('reviews compaction, preserves cancellation, and rejects a stale proposal', async () => {
    const before = 'I prefer receiving concise and short answers.'
    await seed(before)
    await createModel(getDb(), {
      id: 'other',
      name: 'Another model',
      model: 'other',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'rewrite' })
    const pending = Promise.withResolvers<string>()
    const rewrite = spyOn(compaction, 'compactMemories')
      .mockResolvedValue('Prefers concise answers.')
      .mockImplementationOnce(() => pending.promise)
    try {
      mount()
      await flush()
      await enableMemory()
      await viewMemory()
      expect(within(panel()).queryByRole('button', { name: 'Compact' })).toBeNull()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      const compactButton = await waitForElement(() => {
        const item = screen.getByRole('menuitem', { name: 'Compact' })
        return item.getAttribute('aria-disabled') === 'true' ? null : item
      })
      fireEvent.click(compactButton)
      await flush()
      expect((await rewrite.mock.calls[0][0].loadModel()).model.id).toBe('rewrite')
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      const compacting = await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compacting…' }))
      expect(compacting).toHaveAttribute('aria-busy', 'true')
      expect(compacting).toHaveAttribute('aria-disabled', 'true')
      fireEvent.keyDown(compacting, { key: 'Escape' })
      expect(within(panel()).queryByRole('button', { name: 'Edit' })).toBeNull()
      pending.resolve('Prefers concise answers.')
      await flush()
      expect(screen.getByRole('dialog')).toHaveTextContent('Prefers concise answers.')
      expect(screen.getByRole('region', { name: 'Current memory' })).toHaveTextContent(before)
      expect(screen.getByRole('region', { name: 'Proposed memory' })).toHaveTextContent('Prefers concise answers.')
      expect((await getMemoryDocument(getDb())).content).toBe(before)
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      await flush()
      expect((await getMemoryDocument(getDb())).content).toBe(before)
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      await saveMemoryDocument(getDb(), 'Prefers detailed answers.', { expectedContent: before })
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      await flush()
      expect((await getMemoryDocument(getDb())).content).toBe('Prefers detailed answers.')
      expect(screen.getByRole('dialog')).toBeVisible()
    } finally {
      pending.resolve('Prefers concise answers.')
      rewrite.mockRestore()
    }
  })

  it('compacts with the ready default when the selected model has no API key on this device', async () => {
    await seed('Prefers short answers. Prefers brief answers.')
    await createModel(getDb(), { id: 'legacy', name: 'Legacy model', model: 'legacy', provider: 'openai', enabled: 1 })
    await createModel(getDb(), {
      id: defaultModelId,
      name: 'Default model',
      model: 'default',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'legacy' })
    const rewrite = spyOn(compaction, 'compactMemories').mockResolvedValue('Prefers short answers.')
    try {
      mount()
      await flush()
      await enableMemory()
      await viewMemory()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      expect((await rewrite.mock.calls[0][0].loadModel()).model.id).toBe(defaultModelId)
    } finally {
      rewrite.mockRestore()
    }
  })

  it('follows a change of the config default model without a remount', async () => {
    await seed('Prefers short answers. Prefers brief answers.')
    for (const id of ['first', 'second']) {
      await createModel(getDb(), { id, name: id, model: id, provider: 'openai', apiKey: 'test-key', enabled: 1 })
    }
    const setDefault = (id: string) =>
      act(() =>
        useConfigStore.setState({
          config: { defaults: { models: { version: 1, defaultModelId: id, data: [], imageSupport: {} } } },
        }),
      )
    const previous = useConfigStore.getState().config
    const rewrite = spyOn(compaction, 'compactMemories').mockResolvedValue('Prefers short answers.')
    try {
      await setDefault('first')
      mount()
      await flush()
      await enableMemory()
      await viewMemory()
      await setDefault('second')
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      expect((await rewrite.mock.calls[0][0].loadModel()).model.id).toBe('second')
    } finally {
      rewrite.mockRestore()
      useConfigStore.setState({ config: previous })
    }
  })

  it.each([
    {
      error: new compaction.MemoryCompactionError('tooLong'),
      message:
        'The compacted memory was still over the limit, so memory was not changed. Use Edit to shorten it yourself.',
    },
    {
      error: new compaction.MemoryCompactionError('incomplete'),
      message: 'The model stopped before it finished. Try again or choose another model.',
    },
    {
      error: new compaction.MemoryCompactionError('timeout'),
      message: 'The model took too long to answer. Try again or choose another model.',
    },
    {
      error: new compaction.MemoryCompactionError('request'),
      message: 'The model request failed. Try again or choose another model.',
    },
    {
      error: new compaction.MemoryCompactionError('notShorter'),
      message: 'The model could not make memory shorter. You can edit it directly.',
    },
  ])('explains a failed Compact with its own message: $message', async ({ error, message }) => {
    await seed('Prefers short answers. Prefers brief answers.')
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'rewrite' })
    const rewrite = spyOn(compaction, 'compactMemories').mockRejectedValue(error)
    try {
      mount()
      await flush()
      await enableMemory()
      await viewMemory()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      expect(within(panel()).getByRole('alert')).toHaveTextContent(message)
      expect(within(panel()).queryByText('Memory is too long. Shorten it before saving.')).toBeNull()
    } finally {
      rewrite.mockRestore()
    }
  })

  it('ends Compact at its deadline when reading the selected model stalls', async () => {
    await seed('Prefers short answers. Prefers brief answers.')
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'rewrite' })
    mount()
    await flush()
    await enableMemory()
    await viewMemory()
    const read = spyOn(dal, 'getModel').mockImplementation(() => new Promise(() => {}))
    try {
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      expect(read).toHaveBeenCalled()
      await act(() => getClock().tickAsync(90_000))
      await flush()
      expect(within(panel()).getByRole('alert')).toHaveTextContent(
        'The model took too long to answer. Try again or choose another model.',
      )
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      expect(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' }))).toBeVisible()
    } finally {
      read.mockRestore()
    }
  })

  it('offers Apply and Cancel for a proposal while a settings refetch stalls', async () => {
    await seed('Prefers short answers. Prefers brief answers.')
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'rewrite' })
    const rewrite = spyOn(compaction, 'compactMemories').mockResolvedValue('Prefers brief answers.')
    mount()
    await flush()
    await enableMemory()
    await viewMemory()
    const refetch = spyOn(QueryClient.prototype, 'invalidateQueries').mockImplementation(() => new Promise(() => {}))
    try {
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      expect(screen.getByRole('region', { name: 'Proposed memory' })).toHaveTextContent('Prefers brief answers.')
      expect(screen.getByRole('button', { name: 'Apply' })).toBeEnabled()
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled()
    } finally {
      refetch.mockRestore()
      rewrite.mockRestore()
    }
  })

  it('shows progress while compacting and lets Close stop the rewrite', async () => {
    const before = 'Prefers short answers. Prefers brief answers.'
    await seed(before)
    await createModel(getDb(), {
      id: 'rewrite',
      name: 'Rewrite model',
      model: 'test',
      provider: 'openai',
      apiKey: 'test-key',
      enabled: 1,
    })
    await updateSettings(getDb(), { selected_model: 'rewrite' })
    const pending = Promise.withResolvers<string>()
    const rewrite = spyOn(compaction, 'compactMemories').mockReturnValue(pending.promise)
    try {
      mount()
      await flush()
      await enableMemory()
      await viewMemory()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      const status = within(panel()).getByRole('status')
      expect(status).toHaveTextContent('Compacting memory. This can take a few minutes.')
      // Compact only runs on long documents, so the progress sticks above the text instead of trailing it.
      expect(status).toHaveClass('sticky')
      const text = within(panel()).getByRole('document', { name: 'Memory text' })
      expect(status.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      const signal = rewrite.mock.calls[0][0].signal
      await closeMemory()
      expect(signal?.aborted).toBe(true)
      pending.resolve('Prefers brief answers.')
      await flush()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(await getMemoryDocument(getDb())).toEqual({ content: before })
    } finally {
      pending.resolve('Prefers brief answers.')
      rewrite.mockRestore()
    }
  })

  it('keeps the panel open while a save is running', async () => {
    await seed('Original memory')
    mount()
    await flush()
    await enableMemory()
    await startEditing()
    fireEvent.change(editor(), { target: { value: 'Edited memory' } })
    const pending = Promise.withResolvers<memories.MemoryDocument>()
    const write = spyOn(memories, 'saveMemoryDocument').mockReturnValue(pending.promise)
    try {
      fireEvent.click(panelButton('Save'))
      await flush()
      fireEvent.click(screen.getByRole('button', { name: 'Back to Memory' }))
      await flush()
      expect(editor()).toHaveValue('Edited memory')
    } finally {
      pending.resolve({ content: 'Edited memory' })
      write.mockRestore()
    }
  })

  it('cancels an unfinished Compact request when memory is turned off elsewhere', async () => {
    await seed('Prefers short answers. Prefers brief answers.')
    await createModel(getDb(), { ...defaultModels[0], provider: 'openai', apiKey: 'test-key', enabled: 1 })
    await updateSettings(getDb(), { memory_enabled: true, selected_model: defaultModels[0].id })
    const pending = Promise.withResolvers<string>()
    const rewrite = spyOn(compaction, 'compactMemories').mockReturnValue(pending.promise)
    try {
      const { triggerChange } = mount()
      await flush()
      await viewMemory()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      const signal = rewrite.mock.calls[0][0].signal
      expect(signal?.aborted).toBe(false)
      // Another tab or a synced device writes the setting; this page only sees the store change.
      await updateSettings(getDb(), { memory_enabled: false })
      triggerChange(['settings'])
      await flush()
      expect(signal?.aborted).toBe(true)
      expect(within(panel()).queryByRole('alert')).toBeNull()
    } finally {
      pending.resolve('Prefers brief answers.')
      rewrite.mockRestore()
    }
  })

  it('leaves the page and cancels an unfinished Compact request', async () => {
    const before = 'Prefers short answers. Prefers brief answers.'
    await seed(before)
    await createModel(getDb(), { ...defaultModels[0], provider: 'openai', apiKey: 'test-key', enabled: 1 })
    await updateSettings(getDb(), { memory_enabled: true, selected_model: defaultModels[0].id })
    const pending = Promise.withResolvers<string>()
    const rewrite = spyOn(compaction, 'compactMemories').mockReturnValue(pending.promise)
    try {
      mount(
        <>
          <Link to="/">Leave memory</Link>
          <Routes>
            <Route path="/settings/memory/*" element={memoryScreen} />
            <Route path="/" element={<h1>Chat</h1>} />
          </Routes>
        </>,
      )
      await flush()
      await viewMemory()
      fireEvent.pointerDown(panelButton('More'), { button: 0 })
      fireEvent.click(await waitForElement(() => screen.queryByRole('menuitem', { name: 'Compact' })))
      await flush()
      const signal = rewrite.mock.calls[0][0].signal
      expect(signal?.aborted).toBe(false)
      fireEvent.click(screen.getByRole('link', { name: 'Leave memory' }))
      await flush()
      expect(screen.getByRole('heading', { name: 'Chat' })).toBeVisible()
      expect(signal?.aborted).toBe(true)
      expect(await getMemoryDocument(getDb())).toEqual({ content: before })
    } finally {
      pending.resolve('Prefers brief answers.')
      rewrite.mockRestore()
    }
  })
})
