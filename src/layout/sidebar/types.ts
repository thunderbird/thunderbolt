/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { SidebarPreviewLimit } from './use-sidebar-preview-state'
import type { ExportedChat } from './use-export-chat'
import type { DeleteAllChatsDialogRef } from '@/components/delete-all-chats-dialog'
import type { DeleteChatDialogRef } from '@/components/delete-chat-dialog'
import type { UseMutationResult } from '@tanstack/react-query'
import type { ReactNode, RefObject } from 'react'

/** Top-level sidebar sections switchable via the nav toggle. */
export type SidebarSection = 'chats' | 'settings' | 'admin'

/** The sidebar's own narrowed view of a chat row — only what the list renders. */
export type ChatThread = {
  id: string
  title: string | null
  isEncrypted: number
  /** Owning project, or null. Needed so a drag knows whether "Remove from
   *  project" applies to this chat. */
  projectId: string | null
  /** Mini App the chat came from, or null. Drives the row's app icon. */
  miniAppId: string | null
}

export type DeleteChatMutationType = Pick<
  UseMutationResult<void, Error, { id: string }, unknown>,
  'mutate' | 'isPending'
>

export type DeleteAllChatsMutationType = Pick<UseMutationResult<void, Error, void, unknown>, 'mutate' | 'isPending'>

export type ChatListProps = {
  recents?: SidebarPreviewLimit & { retry?: () => void }
  chatThreads: ChatThread[]
  currentChatThreadId?: string
  isCollapsed: boolean
  isMobile: boolean
  deleteAllChatsMutation: DeleteAllChatsMutationType
  deleteChatMutation: DeleteChatMutationType
  deleteAllChatsDialogRef: RefObject<DeleteAllChatsDialogRef | null>
  deleteChatDialogRef: RefObject<DeleteChatDialogRef | null>
  threadIdRef: RefObject<string | null>
  mobileNavToggle: ReactNode
  mobileSecondaryNavigation: ReactNode
  onChatClick: (threadId: string, miniAppId: string | null) => void
  onRename: (threadId: string, title: string) => void
  /** Open the project picker for a chat. The sidebar owns the dialog. */
  onMoveToProject: (threadId: string, currentProjectId: string | null) => void
  /** Save the chat to a file that Import Data reads back. */
  onExport: (chat: ExportedChat) => void
}

export type ChatListItemProps = {
  thread: ChatThread
  isActive: boolean
  isMobile: boolean
  deleteChatMutation: DeleteChatMutationType
  threadIdRef: RefObject<string | null>
  deleteChatDialogRef: RefObject<DeleteChatDialogRef | null>
  onChatClick: (threadId: string, miniAppId: string | null) => void
  onRename: (threadId: string, title: string) => void
  onMoveToProject: (threadId: string, currentProjectId: string | null) => void
  onExport: (chat: ExportedChat) => void
}
