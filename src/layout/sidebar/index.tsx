/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ExportOptionsDialog } from '@/components/export-options'
import type { DeleteAllChatsDialogRef } from '@/components/delete-all-chats-dialog'
import type { DeleteChatDialogRef } from '@/components/delete-chat-dialog'
import { Sidebar as SidebarRoot, useSidebar } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAuth, useDatabase } from '@/contexts'
import { deleteChat } from '@/chats/delete-chats'
import { getAllChatThreads, updateChatThread } from '@/dal'
import { useCreateNewChat } from '@/hooks/use-create-new-chat'
import { useDeleteNonProjectChats } from '@/hooks/use-delete-non-project-chats'
import { useIsMobile } from '@/hooks/use-mobile'
import { useSettings } from '@/hooks/use-settings'
import { trackEvent } from '@/lib/posthog'
import { pagePath } from '@/pages/page-path'
import { useSearchPalette } from '@/search/search-palette-context'
import { useLingui } from '@lingui/react/macro'
import { useMutation } from '@tanstack/react-query'
import { useQuery } from '@powersync/tanstack-react-query'
import { Suspense, lazy, useCallback, useMemo, useRef } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { ChatSidebarContent } from './chat-sidebar'
import { ExportChatNotice } from './export-chat-notice'
import { useExportChat } from './use-export-chat'
import { SettingsSidebarContent } from './settings-sidebar'
import { useSidebarSection } from './use-sidebar-section'
import { useVisibleSections } from './use-visible-sections'
import { loadAdminModule } from '@/lib/admin-module'
import { PageFallback } from '@/loading'
import { toCompilableQuery } from '@powersync/drizzle-driver'

const AdminSidebar = lazy(async () => ({ default: (await loadAdminModule()).AdminSidebar }))

/**
 * Main sidebar component that orchestrates between chat and settings sidebars
 */
export default function Sidebar() {
  const db = useDatabase()
  const navigate = useNavigate()
  const location = useLocation()
  const { closeMobileSidebar, state } = useSidebar()
  const { isMobile } = useIsMobile()
  const { open: openSearchPalette } = useSearchPalette()
  const deleteAllChatsDialogRef = useRef<DeleteAllChatsDialogRef>(null)
  const deleteChatDialogRef = useRef<DeleteChatDialogRef>(null)
  const threadIdRef = useRef<string | null>(null)

  const { chatThreadId } = useParams()
  const [searchParams] = useSearchParams()
  const currentChatThreadId = chatThreadId ?? searchParams.get('chat') ?? undefined

  // Only use collapsed icon view on desktop, not mobile
  const isCollapsed = !isMobile && state === 'collapsed'

  const { activeSection: routeSection, setActiveSection } = useSidebarSection(location.pathname)
  // Subscribed here rather than in `ChatSidebarContent`, which is unmounted
  // while another section is open: a `/config` or session answer that lands
  // then must still pull the sidebar back to chats. Minimal mode drops
  // Settings; Admin stays for admins.
  const visibleSections = useVisibleSections()
  const activeSection = visibleSections.includes(routeSection) ? routeSection : 'chats'

  const { experimentalFeatureTasks } = useSettings({
    experimental_feature_tasks: false,
  })

  const { data } = useQuery({
    queryKey: ['chatThreads'],
    query: toCompilableQuery(getAllChatThreads(db)),
    placeholderData: (previousData) => previousData,
  })

  const chatThreads = useMemo(() => data ?? [], [data])

  const deleteChatMutation = useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      await deleteChat(db, id)
    },
    onSuccess: async () => {
      const deletedChatId = threadIdRef.current
      trackEvent('chat_delete', { chat_id: deletedChatId })
      deleteChatDialogRef.current?.close()
      threadIdRef.current = null

      if (deletedChatId === currentChatThreadId) {
        navigate('/chats/new')
      }
    },
  })

  const renameChatMutation = useMutation({
    mutationFn: async ({ id, title }: { id: string; title: string }) => {
      await updateChatThread(db, id, { title })
    },
  })

  const renameMutate = renameChatMutation.mutate
  const handleRename = useCallback(
    (threadId: string, title: string) => {
      renameMutate({ id: threadId, title })
    },
    [renameMutate],
  )

  const { t } = useLingui()
  const authClient = useAuth()
  const { data: session } = authClient.useSession()
  const {
    pendingChat: pendingExportChat,
    requestExport,
    cancelExport,
    startExport,
    errorMessage: exportErrorMessage,
    dismissError: dismissExportError,
  } = useExportChat(db, {
    id: session?.user?.id ?? '',
    email: session?.user?.email ?? null,
  })

  const deleteAllChats = useDeleteNonProjectChats()
  const deleteAllChatsMutation = useMutation({
    mutationFn: deleteAllChats,
    onSuccess: () => {
      deleteAllChatsDialogRef.current?.close()
    },
  })

  // Keep the current chat mounted until the mobile sidebar has fully covered
  // it. Hydrating and mounting a long destination chat during the 300ms close
  // animation competes for the main thread and makes the gesture visibly jank.
  // Desktop navigation remains synchronous.
  const navigateAndCloseSidebar = useCallback(
    async (path: string, returnTo?: string) => {
      if (isMobile) {
        await closeMobileSidebar()
      }
      navigate(path, returnTo ? { state: { returnTo } } : undefined)
    },
    [closeMobileSidebar, isMobile, navigate],
  )

  const startNewChat = useCreateNewChat()
  const createNewChat = async () => {
    if (isMobile) {
      await closeMobileSidebar()
    }
    startNewChat()
  }

  const handleChatClick = useCallback(
    (threadId: string) => {
      trackEvent('chat_select', { chat_id: threadId })
      void navigateAndCloseSidebar(`/chats/${threadId}`)
    },
    [navigateAndCloseSidebar],
  )

  const handleNavigate = (path: string) => {
    void navigateAndCloseSidebar(path)
  }

  return (
    <SidebarRoot collapsible={isMobile ? 'offcanvas' : 'icon'}>
      <TooltipProvider>
        {activeSection === 'admin' ? (
          <Suspense fallback={<PageFallback />}>
            <AdminSidebar
              isCollapsed={isCollapsed}
              onSectionChange={setActiveSection}
              onNavigate={handleNavigate}
              onSearchClick={openSearchPalette}
            />
          </Suspense>
        ) : activeSection === 'settings' ? (
          <SettingsSidebarContent
            isCollapsed={isCollapsed}
            onSectionChange={setActiveSection}
            onSettingsNavigate={handleNavigate}
            onSearchClick={openSearchPalette}
          />
        ) : (
          <ChatSidebarContent
            isMobile={isMobile}
            isCollapsed={isCollapsed}
            chatThreads={chatThreads}
            currentChatThreadId={currentChatThreadId}
            deleteAllChatsMutation={deleteAllChatsMutation}
            deleteChatMutation={deleteChatMutation}
            deleteAllChatsDialogRef={deleteAllChatsDialogRef}
            deleteChatDialogRef={deleteChatDialogRef}
            threadIdRef={threadIdRef}
            showTasks={experimentalFeatureTasks.value}
            showPages
            activeSection={activeSection}
            onSectionChange={setActiveSection}
            onCreateNewChat={createNewChat}
            onTasksClick={() => handleNavigate('/tasks')}
            onPageClick={(pageId, returnTo) => {
              void navigateAndCloseSidebar(pagePath(pageId), returnTo)
            }}
            onRename={handleRename}
            onExport={requestExport}
            onChatClick={handleChatClick}
            onSearchClick={openSearchPalette}
          />
        )}
      </TooltipProvider>
      <ExportOptionsDialog
        open={pendingExportChat !== null}
        scope={{ kind: 'chat', threadId: pendingExportChat?.id ?? '' }}
        title={t`Export this chat`}
        description={t`Choose what goes into the file.`}
        onExport={(includeFiles) => pendingExportChat && startExport(pendingExportChat, includeFiles)}
        onCancel={cancelExport}
      />
      <ExportChatNotice errorMessage={exportErrorMessage} onDismiss={dismissExportError} />
    </SidebarRoot>
  )
}
