/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import '@/testing-library'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import * as platform from '@/lib/platform'
import * as tauri from '@tauri-apps/api/core'
import { ChatAddMenu } from '@/components/chat/chat-add-menu'
import { LocalFolderChip } from './folder-chip'
import { useLocalFileShareState } from './use-local-file-share-state'
import { isLocalFilesCurrent, revokeLocalFiles, useLocalFilesStore } from './connection'

const Composer = ({ thread, enabled = true }: { thread: string; enabled?: boolean }) => {
  const folder = useLocalFileShareState(thread, enabled)
  return (
    <>
      <ChatAddMenu onShareFolder={folder.canChoose ? () => void folder.choose() : undefined} />
      {folder.grant && <LocalFolderChip root={folder.grant.root} onRemove={() => void folder.revoke()} />}
    </>
  )
}

describe('composer folder sharing', () => {
  afterEach(cleanup)
  it('hides the action on an unsupported platform or when the agent cannot use tools', () => {
    const mac = spyOn(platform, 'isMacDesktop').mockReturnValue(false)
    try {
      const view = render(<Composer thread="chat-1" />)
      expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
      mac.mockReturnValue(true)
      view.rerender(<Composer thread="chat-1" enabled={false} />)
      expect(screen.queryByRole('button', { name: 'Add to chat' })).toBeNull()
    } finally {
      mac.mockRestore()
    }
  })
  it('opens the native picker from the composer, binds the grant to one chat, and revokes from the chip', async () => {
    const mac = spyOn(platform, 'isMacDesktop').mockReturnValue(true)
    const invoke = spyOn(tauri, 'invoke').mockImplementation(
      async (command) =>
        (command === 'local_files_grant' ? { generation: 3, root: '/Users/test/Desktop' } : undefined) as never,
    )
    try {
      const view = render(<Composer thread="chat-1" />)
      expect(invoke).not.toHaveBeenCalled()
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Add to chat' }), { button: 0, ctrlKey: false })
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Share local folder' }))
      })
      expect(invoke).toHaveBeenLastCalledWith(
        'local_files_grant',
        expect.objectContaining({
          chatThreadId: 'chat-1',
          message: 'Choose a folder to share with this chat.',
          prompt: expect.any(String),
        }),
      )
      expect(isLocalFilesCurrent(3, 'chat-1')).toBe(true)
      expect(isLocalFilesCurrent(3, 'chat-2')).toBe(false)
      expect(screen.getByText('Shared folder: /Users/test/Desktop')).toBeVisible()
      view.rerender(<Composer thread="chat-2" />)
      expect(screen.queryByText('Shared folder: /Users/test/Desktop')).toBeNull()
      // Cancelling a new picker preserves the prior chat grant.
      invoke.mockImplementation(async () => null as never)
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Add to chat' }), { button: 0, ctrlKey: false })
      await act(async () => {
        fireEvent.click(screen.getByRole('menuitem', { name: 'Share local folder' }))
      })
      expect(isLocalFilesCurrent(3, 'chat-1')).toBe(true)
      view.rerender(<Composer thread="chat-1" />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Revoke shared folder access' }))
      })
      expect(invoke).toHaveBeenLastCalledWith('local_files_revoke')
      expect(useLocalFilesStore.getState().grant).toBeNull()
      expect(isLocalFilesCurrent(3, 'chat-1')).toBe(false)
    } finally {
      await revokeLocalFiles()
      invoke.mockRestore()
      mac.mockRestore()
    }
  })
})
