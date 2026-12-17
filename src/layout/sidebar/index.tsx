/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { ExportOptionsDialog } from '@/components/export-options'
import type { DeleteAllChatsDialogRef } from '@/components/delete-all-chats-dialog'
import type { DeleteChatDialogRef } from '@/components/delete-chat-dialog'
import { Sidebar as SidebarRoot, useSidebar } from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  useIncognitoFocusSession,
  useWithoutIncognito,
} from '@/components/chat/retention-prototype/in-app/in-app-retention'
import { useAuth, useDatabase } from '@/contexts'
import { deleteChat } from '@/chats/delete-chats'
import { getAllChatThreads, updateChatThread } from '@/dal'
import { useCreateNewChat } from '@/hooks/use-create-new-chat'
import { useDeleteNonProjectChats } from '@/hooks/use-delete-non-project-chats'
import { useIsMobile } from '@/hooks/use-mobile'
import { useSettings } from '@/hooks/use-settings'
import { trackEvent } from '@/lib/posthog'
import { miniAppPath, useChatDestination } from '@/mini-apps/use-chat-destination'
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

  const allChatThreads = useMemo(() => data ?? [], [data])
  // Dev-only retention prototype: incognito sessions stay out of the list until saved.
  const chatThreads = useWithoutIncognito(allChatThreads)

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
    async (path: string) => {
      if (isMobile) {
        await closeMobileSidebar()
      }
      navigate(path)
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

  const chatDestination = useChatDestination()

  const handleChatClick = useCallback(
    // `miniAppId` comes from the row rather than being looked up here: the row
    // already has it, and depending on `chatThreads` churned this callback's
    // identity on every live-query result — which re-rendered every memoized
    // row in the list.
    (threadId: string, miniAppId: string | null) => {
      trackEvent('chat_select', { chat_id: threadId })
      // A chat that came from an app opens inside it, not at `/chats/:id` —
      // see `useChatDestination` for when that isn't possible.
      void navigateAndCloseSidebar(chatDestination(threadId, miniAppId))
    },
    [chatDestination, navigateAndCloseSidebar],
  )

  const incognitoFocus = useIncognitoFocusSession() !== null

  const handleNavigate = (path: string) => {
    void navigateAndCloseSidebar(path)
  }

  return (
    // Dev-only retention prototype: incognito slides the sidebar fully off-canvas rather than to its rail.
    <SidebarRoot collapsible={isMobile || incognitoFocus ? 'offcanvas' : 'icon'}>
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
            // Web and desktop only, gated on viewport to match `MiniAppPage`
            // (which explains itself if a deep link lands here anyway).
            showMiniApps={!isMobile}
            activeSection={activeSection}
            onSectionChange={setActiveSection}
            onCreateNewChat={createNewChat}
            onTasksClick={() => handleNavigate('/tasks')}
            onMiniAppClick={(appId) => handleNavigate(miniAppPath(appId))}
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
