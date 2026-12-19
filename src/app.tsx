/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getCurrentWindow } from '@tauri-apps/api/window'
import { I18nProvider } from '@lingui/react'
import { useLingui } from '@lingui/react/macro'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient } from '@/lib/query-client'
import { createBrowserRouter, Navigate, Route, RouterProvider, Routes } from 'react-router'
import { PowerSyncContext } from '@powersync/react'

import { i18n } from '@/i18n'

import ChatDetailPage from '@/chats/detail'
import MagicLinkVerify from '@/components/magic-link-verify'
import OAuthCallback from '@/components/oauth-callback'
import TinfoilCallback from '@/components/tinfoil-callback'
import { OtariCallback } from '@/components/otari-connection/otari-callback'
import OpenRouterCallback from '@/components/openrouter-callback'
import { AccountDeleted } from '@/components/account-deleted'
import { DeviceRevoked } from '@/components/device-revoked'
import { SignedOut } from '@/components/signed-out'
import { StorageUnavailableScreen } from '@/components/storage-unavailable-screen'
import NotFound from '@/components/not-found'
import { WindowControls } from '@/components/window-controls'
import ChatLayout from '@/layout/main-layout'
import SettingsLayout from '@/settings/layout'
import { AccountEntryLayout, AccountEntryPage } from '@/account-entry'
import { SectionLayout } from '@/layout/section-layout'
import { AdminRoute } from '@/layout/admin-route'
import { ConfigurationRoute } from '@/layout/configuration-route'
import {
  SettingsIndex,
  SettingsLocationProvider,
  settingsHomePath,
  useSettingsLocationContext,
  useSettingsLocations,
} from '@/layout/settings-modal'
import { loadAdminModule } from '@/lib/admin-module'
import { HapticsProvider } from '@/hooks/use-haptics'
import { AuthProvider, DatabaseProvider, HttpClientProvider, SignInModalProvider } from '@/contexts'
import { usePageTracking } from '@/hooks/use-analytics'
import { useAnalyticsConsent } from '@/hooks/use-analytics-consent'
import { useAppLanguage } from '@/hooks/use-app-language'
import { useUnitDefaults } from '@/hooks/use-unit-defaults'
import { useConfigSync } from '@/hooks/use-config-sync'
import { useDeepLinkListener } from '@/hooks/use-deep-link-listener'
import { useKeyboardInset } from '@/hooks/use-keyboard-inset'
import { useViewportLock } from '@/hooks/use-viewport-lock'
import { useDeviceSessionBinding } from '@/hooks/use-device-session-binding'
import { useMcpSync } from '@/hooks/use-mcp-sync'
import { useLegacyGoogleMigration } from '@/integrations/google-mcp/use-legacy-google-migration'
import { useBootstrapSystemAgents } from '@/hooks/use-bootstrap-system-agents'
import { useOrgResourcesSync } from '@/org/use-org-resources-sync'
import { PostHogProvider } from '@/lib/posthog'
import { ThemeProvider } from '@/lib/theme-provider'
import { AppErrorScreen } from './components/app-error-screen'
import { UpgradeRequired } from './components/upgrade-required'
import { useConfigStore } from '@/api/config-store'
import { getAppVersion, isVersionBelowMinimum } from '@/lib/app-version'
import { AuthGate } from './components/auth-gate'
import { OnboardingDialog } from './components/onboarding/onboarding-dialog'
import { MemoryDefaultNoticeProvider } from './components/memory-default-notice'
import { PendingDeviceModal } from './components/pending-device-modal'
import { UpdateNotification } from './components/update-notification'
import { SavedFileNotice } from './components/saved-file-notice'
import { ExternalLinkDialogProvider } from './components/chat/markdown-utils'
import { ContentViewProvider } from './content-view/context'
import { useAppInitialization } from './hooks/use-app-initialization'
import { useAppVersionUnsupportedListener } from './hooks/use-app-version-unsupported-listener'
import { useMigrationRecoveryKey } from './hooks/use-migration-recovery-key'
import { RecoveryKeyDialog } from './components/recovery-key-dialog'
import { UnsavedRecoveryPhrasePrompt } from './components/unsaved-recovery-phrase-prompt'
import { RecoveryContinuityProvider } from './components/recovery-continuity'
import { useSafeAreaInset } from './hooks/use-safe-area-inset'
import Layout from './layout'
import { loadSearchPalette } from '@/search/palette/search-palette-loader'
import { MCPProvider } from './lib/mcp-provider'
import { ProxyFetchProvider } from './lib/proxy-fetch-context'
import Loading from './loading'
import type { InitData } from './types'
import { useSettings } from './hooks/use-settings'
import { isSsoMode } from './lib/auth-mode'
import { isTauri } from './lib/platform'
import { getPowerSyncInstance } from './db/powersync/sync-state'
import { type ComponentProps, type ReactNode, Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { isCurrentServer, useLocalSettingsStore } from '@/stores/local-settings-store'
import { createAuthenticatedClient } from '@/lib/http'
import { getAuthToken } from '@/lib/auth-token'
import { markAppMounted } from '@/lib/init-timing'
import { preloadInBackground } from '@/lib/after-paint'
import { takeDeviceApprovalReturn } from '@/lib/device-approval-return'
import { LazyMotion } from 'framer-motion'
import { ProjectRedirect } from '@/projects/project-redirect'
import { ssoEmailCodePath } from '@/lib/sso-paths'

// Loaded after first paint so framer-motion feature code lives in an
// async chunk instead of the entry bundle.
const loadMotionFeatures = () => import('@/lib/motion-features').then((mod) => mod.default)

// Pages below ship in their own async chunk; the layouts that host them are
// static so route navigation only swaps the inner content. ChatLayout and
// ChatDetailPage stay in the entry bundle so the landing page is instant.
//
// Every loader in this map is both the `lazy()` source for its route and part
// of `preloadAllRouteChunks`, so a new lazy route added here is warmed on the
// Tauri apps automatically. Deployment-specific chunks (SSO, dev-only routes)
// live outside the map.
const routeChunkLoaders = {
  tasks: () => import('@/tasks'),
  miniApp: () => import('@/mini-apps/mini-app-page'),
  preferences: () => import('@/settings/preferences'),
  models: () => import('@/settings/models'),
  search: () => import('@/settings/search'),
  memory: () => import('@/settings/memory'),
  devices: () => import('@/settings/devices'),
  connections: () => import('@/settings/connections'),
  skills: () => import('@/settings/skills'),
  agents: () => import('@/routes/settings/agents'),
  // The CLI device-authorization approval page is off the chat/landing
  // critical path (only reached via a QR/link).
  deviceApproval: () => import('@/components/device-approval'),
  // Reached only from an invitation email's link.
  inviteAccept: () => import('@/components/invite-accept'),
}

const TasksPage = lazy(routeChunkLoaders.tasks)
const MiniAppPage = lazy(routeChunkLoaders.miniApp)
const PreferencesSettingsPage = lazy(routeChunkLoaders.preferences)
const ModelsPage = lazy(routeChunkLoaders.models)
const SearchSettingsPage = lazy(routeChunkLoaders.search)
const MemorySettingsPage = lazy(routeChunkLoaders.memory)
const DevicesSettingsPage = lazy(routeChunkLoaders.devices)
const ConnectionsPage = lazy(routeChunkLoaders.connections)
const SkillsPage = lazy(routeChunkLoaders.skills)
const AgentsSettingsPage = lazy(routeChunkLoaders.agents)
const DeviceApproval = lazy(routeChunkLoaders.deviceApproval)
const InviteAcceptPage = lazy(routeChunkLoaders.inviteAccept)
// The admin screens (UNLICENSED `admin/`) are shown only to org admins: deliberately cold, not in
// routeChunkLoaders, so the desktop preload never fetches them for everyone else.
const AdminApp = lazy(loadAdminModule)

// Voice settings is feature-flagged and hidden by default, so it's a
// deliberately-cold chunk (outside routeChunkLoaders) — lazy but not warmed.
const VoiceSettingsPage = lazy(() => import('@/settings/voice'))

// Keep SSO out of consumer builds' startup requests. SSO deployments warm the
// redirect during initialization so routing doesn't add a chunk-fetch waterfall.
const loadSsoRedirect = () => import('@/components/sso-sign-in')
const SsoRedirect = lazy(loadSsoRedirect)
// Same chunk as the redirect, so it costs nothing extra once the redirect is warm.
const SsoEmailCodePage = lazy(async () => ({ default: (await loadSsoRedirect()).SsoEmailCodePage }))
// Reached only after a failed SSO login: deliberately cold, not in routeChunkLoaders.
const SsoError = lazy(() => import('@/components/sso-error'))

// Dev-only routes: guarded by import.meta.env.DEV so Vite eliminates
// both the lazy() call and the dynamic import() from production builds.
const DevSettingsPage = import.meta.env.DEV ? lazy(() => import('@/settings/dev-settings')) : () => null
const MessageSimulatorPage = import.meta.env.DEV ? lazy(() => import('./devtools/message-simulator')) : () => null

/**
 * Prefetch lazily routed chunks after core initialization, yielding between
 * imports. Tauri serves these from local disk; the web build keeps true lazy
 * loading to protect its first load. Dynamic imports are memoized, so the `lazy()`
 * components resolve from the same in-flight module records.
 */
const preloadAllRouteChunks = () => {
  return preloadInBackground(Object.values(routeChunkLoaders))
}

const AppContent = ({ initData }: { initData: InitData }) => {
  useDeviceSessionBinding()
  useMcpSync()
  useLegacyGoogleMigration()
  useBootstrapSystemAgents()
  useOrgResourcesSync()
  useConfigSync()
  useAppLanguage()
  useAnalyticsConsent()
  useUnitDefaults()
  useKeyboardInset()
  useViewportLock()
  useSafeAreaInset()

  // Start only after core initialization has mounted the app, regardless of its
  // entry route. Serial warming yields between chunks but can overlap hydration.
  useEffect(() => {
    if (isTauri()) {
      return preloadAllRouteChunks()
    }
  }, [])

  // A data router, so screens can block a navigation (`useBlocker`) while they hold unsaved edits.
  const [router] = useState(() =>
    createBrowserRouter([
      {
        path: '*',
        element: (
          <>
            <AppRoutes initData={initData} />
            <UpdateNotification />
            <SavedFileNotice />
            <PendingDeviceModal />
          </>
        ),
      },
    ]),
  )
  return <RouterProvider router={router} />
}

/**
 * Home shell for the authenticated `/` tree. When the user lands here right after
 * completing login for a CLI device-approval request, replay the stashed `/device`
 * URL (see `device-approval-return.ts`) so the approval page reopens pre-filled.
 * Read once on mount via a lazy initializer, so normal landings are a no-op.
 */
const HomeShell = ({ sidebarOpen, overlay }: { sidebarOpen: boolean; overlay: ReactNode }) => {
  const [deviceReturn] = useState(takeDeviceApprovalReturn)
  if (deviceReturn) {
    return <Navigate to={deviceReturn} replace />
  }
  return (
    <MemoryDefaultNoticeProvider>
      <Layout initialSidebarOpen={sidebarOpen} overlay={overlay} />
      <OnboardingDialog />
    </MemoryDefaultNoticeProvider>
  )
}

/**
 * The Settings modal's routes. They match the real URL while the app routes render the page
 * underneath (see `useSettingsLocations`), so opening Settings never unmounts the open chat.
 */
const SettingsRoutes = ({ showVoice }: { showVoice: boolean }) => {
  const { settingsLocation } = useSettingsLocationContext()
  if (!settingsLocation) {
    return null
  }
  return (
    <Routes location={settingsLocation}>
      <Route path="settings" element={<SettingsLayout />}>
        <Route index element={<SettingsIndex />} />
        <Route path="preferences" element={<PreferencesSettingsPage />} />
        {/* Item pages (/new, /:id, /:id/edit) are read from the splat by the page itself. */}
        <Route path="models/*" element={<ModelsPage />} />
        <Route path="search" element={<SearchSettingsPage />} />
        <Route path="memory/*" element={<MemorySettingsPage />} />
        {showVoice && <Route path="voice" element={<VoiceSettingsPage />} />}
        <Route path="devices" element={<DevicesSettingsPage />} />
        <Route path="connections" element={<ConnectionsPage />} />
        {/* Legacy paths: MCP servers and integrations merged into Connections; Agents and
            Skills moved out of Settings into the main sidebar. */}
        <Route path="mcp-servers" element={<Navigate to="/settings/connections" replace />} />
        <Route path="integrations" element={<Navigate to="/settings/connections" replace />} />
        <Route path="agents" element={<Navigate to="/agents" replace />} />
        <Route path="skills" element={<Navigate to="/skills" replace />} />
        {import.meta.env.DEV && <Route path="dev-settings" element={<DevSettingsPage />} />}
        {import.meta.env.DEV && <Route path="message-simulator" element={<MessageSimulatorPage />} />}
        <Route path="*" element={<Navigate to={settingsHomePath} replace />} />
      </Route>
    </Routes>
  )
}

const AppRoutes = ({ initData }: { initData: InitData }) => {
  usePageTracking()
  useDeepLinkListener()

  const { experimentalFeatureTasks, experimentalFeatureVoice } = useSettings({
    experimental_feature_tasks: initData.experimentalFeatureTasks,
    experimental_feature_voice: initData.experimentalFeatureVoice,
  })

  const ssoMode = isSsoMode()
  const settingsLocations = useSettingsLocations()

  return (
    <SettingsLocationProvider value={settingsLocations}>
      <Suspense fallback={<Loading />}>
        <Routes location={settingsLocations.appLocation}>
          {/* Auth flow routes - NO guards (must work during auth) */}
          <Route path="/oauth/callback" element={<OAuthCallback />} />
          <Route path="/oauth/otari" element={<OtariCallback />} />
          <Route path="/oauth/openrouter/:flowId" element={<OpenRouterCallback />} />
          <Route path="/oauth/tinfoil" element={<TinfoilCallback />} />
          <Route path="/auth/verify" element={<MagicLinkVerify />} />
          <Route path="/device" element={<DeviceApproval />} />
          <Route path="/invite/:token" element={<InviteAcceptPage />} />

          {/* SSO redirect route — no guard, only in OIDC/SAML mode */}
          {ssoMode && <Route path="/sso-redirect" element={<SsoRedirect />} />}
          {ssoMode && <Route path="/sso-error" element={<SsoError />} />}
          {ssoMode && <Route path={ssoEmailCodePath} element={<SsoEmailCodePage />} />}

          {/* Account entry remains available even when anonymous access bypasses the waitlist. */}
          {!ssoMode && (
            <Route element={<AuthGate require="unauthenticated" />}>
              <Route path="sign-in" element={<AccountEntryLayout />}>
                <Route index element={<AccountEntryPage />} />
              </Route>
            </Route>
          )}
          {/* Preserve existing bookmarks without keeping a second sign-in surface. */}
          <Route path="waitlist" element={<Navigate to={ssoMode ? '/sso-redirect' : '/sign-in'} replace />} />

          {/* Main app routes - authenticated only. The gate decides redirect
            targets internally from VITE_AUTH_MODE + VITE_AUTH_ENABLE_ANONYMOUS. */}
          <Route element={<AuthGate require="authenticated" />}>
            {/* Each child layout wraps its main column in `CreateItemLayout`;
              without it, quick-create panels can't open on its routes. */}
            <Route
              path="/"
              element={
                <HomeShell
                  sidebarOpen={initData.sidebarOpen}
                  overlay={<SettingsRoutes showVoice={experimentalFeatureVoice.value} />}
                />
              }
            >
              {/* Home routes with HomeLayout */}
              <Route element={<ChatLayout />}>
                <Route index element={<Navigate to="/chats/new" replace />} />
                <Route path="chats/:chatThreadId" element={<ChatDetailPage />} />
                {experimentalFeatureTasks.value && <Route path="tasks" element={<TasksPage />} />}
                {/* Preserve existing project links after moving projects into the sidebar. */}
                <Route path="projects" element={<ProjectRedirect />} />
                <Route path="projects/:projectId" element={<ProjectRedirect />} />
                <Route path="apps/:appId" element={<MiniAppPage />} />
                {/* The simulator moved into Settings; keep the old dev URL working. */}
                {import.meta.env.DEV && (
                  <Route path="message-simulator" element={<Navigate to="/settings/message-simulator" replace />} />
                )}
              </Route>

              {/* Admin keeps its chrome in minimal mode, unlike Settings, so a minimal deployment can be administered. */}
              <Route element={<AdminRoute />}>
                <Route path="admin" element={<SectionLayout />}>
                  <Route index element={<AdminApp />} />
                  <Route path="*" element={<AdminApp />} />
                </Route>
              </Route>

              {/* Agents and Skills: main-sidebar destinations, in the same page chrome as admin. */}
              <Route element={<ConfigurationRoute />}>
                <Route element={<SectionLayout />}>
                  <Route path="agents" element={<AgentsSettingsPage />} />
                  <Route path="skills" element={<SkillsPage />} />
                </Route>
              </Route>
            </Route>
          </Route>

          {/* Fallback routes - no guards */}
          <Route path="/signed-out" element={ssoMode ? <SignedOut /> : <Navigate to="/sign-in" replace />} />
          <Route path="/account-deleted" element={<AccountDeleted />} />
          <Route path="/device-revoked" element={<DeviceRevoked />} />
          <Route path="/not-found" element={<NotFound />} />
          <Route path="*" element={<Navigate to="/not-found" replace />} />
        </Routes>
      </Suspense>
    </SettingsLocationProvider>
  )
}

/**
 * The seamless v1→v2 migration's one-time phrase dialog.
 *
 * Its own component purely so the copy can go through `useLingui`: `App`
 * renders the `I18nProvider`, so a hook call there would read the context from
 * ABOVE it and never follow a language change.
 */
const MigrationRecoveryKeyDialog = ({
  open,
  recoveryKey,
  onDone,
}: {
  open: boolean
  recoveryKey: string
  onDone: () => void
}) => {
  const { t } = useLingui()
  return (
    <RecoveryKeyDialog
      open={open}
      recoveryKey={recoveryKey}
      title={t`Save your new recovery phrase`}
      description={t`Your encryption was upgraded and a new 24-word recovery phrase was generated. Write it down in order and store it somewhere safe. This phrase won't be shown again.`}
      onDone={onDone}
    />
  )
}

export const App = () => {
  // Lazy initializer = runs exactly once on first render; records the
  // "React mounted" mark for startup telemetry.
  useState(markAppMounted)
  const { initData, initError, clearDatabase } = useAppInitialization()
  const cloudUrl = useLocalSettingsStore((state) => state.cloudUrl)
  useConfigStore((state) => state.config.authMode)
  const ssoMode = isSsoMode()
  const httpClient = useMemo(
    () =>
      createAuthenticatedClient(cloudUrl, getAuthToken, {
        credentials: ssoMode ? 'include' : undefined,
        isCurrent: () => isCurrentServer(cloudUrl),
      }),
    [cloudUrl, ssoMode],
  )
  const { migrationRecoveryKey, clearMigrationRecoveryKey } = useMigrationRecoveryKey()
  useAppVersionUnsupportedListener()

  // Start the palette's chunk during boot so it is in memory by the time
  // `SearchPaletteProvider` mounts and asks for it — that provider sits behind
  // core initialization in `Layout`, so fetching only from there leaves a
  // window where Cmd+K has nothing to show. ~10KB, for the one surface
  // reachable by keyboard from anywhere. Unlike `preloadAllRouteChunks` this
  // runs on web too; that policy is about not warming *every* route.
  useEffect(() => {
    void loadSearchPalette()
    if (isSsoMode()) {
      // Speculative loading must not interrupt startup; the route owns failures.
      void loadSsoRedirect().catch(() => {})
    }
  }, [])

  // Show the Tauri window after React mounts and CSS is applied.
  // The window starts hidden (tauri.conf.json visible: false) to prevent
  // the WebView's default white background from flashing before the theme loads.
  useEffect(() => {
    if (isTauri()) {
      getCurrentWindow().show().catch(console.error)
    }
  }, [])

  // Reactive gate: re-evaluates whenever the config store updates, so the
  // upgrade screen tracks the current server-enforced minimum.
  const minAppVersion = useConfigStore((s) => s.config.minAppVersion)
  const forceUpgrade = useConfigStore((s) => s.forceUpgrade)
  const forceUpgradeMinVersion = useConfigStore((s) => s.forceUpgradeMinVersion)
  const appVersion = getAppVersion()
  // A response-triggered 426 (`forceUpgrade`) blocks immediately for the session;
  // the config-driven semver gate blocks on every load below the enforced minimum.
  // Same rule the sync layer enforces via `isAppVersionUnsupported` — shared so the
  // blocker and the sync teardown can never disagree about what "too old" means.
  const upgradeRequired = forceUpgrade || isVersionBelowMinimum(appVersion, minAppVersion)

  const renderAppContent = () => {
    if (upgradeRequired) {
      return (
        <UpgradeRequired
          currentVersion={appVersion ?? 'unknown'}
          minVersion={forceUpgradeMinVersion ?? minAppVersion ?? 'unknown'}
        />
      )
    }
    if (initError) {
      if (initError.code === 'STORAGE_UNAVAILABLE') {
        return <StorageUnavailableScreen />
      }
      return <AppErrorScreen error={initError} onClearDatabase={clearDatabase} />
    }

    // TODO: PowerSync is our only database provider, so we can safely assert it's not null.
    // We may need to refactor the database classes to make this more robust.
    const powerSyncInstance = getPowerSyncInstance()

    if (!initData || !powerSyncInstance) {
      return <Loading />
    }

    return (
      <PowerSyncContext.Provider
        value={powerSyncInstance as unknown as ComponentProps<typeof PowerSyncContext.Provider>['value']}
      >
        <QueryClientProvider client={queryClient}>
          <DatabaseProvider db={initData.db}>
            <HttpClientProvider httpClient={httpClient}>
              <AuthProvider cloudUrl={cloudUrl}>
                <SignInModalProvider>
                  <PostHogProvider client={initData.posthogClient}>
                    <ProxyFetchProvider>
                      <MCPProvider>
                        <HapticsProvider>
                          <ContentViewProvider>
                            <ExternalLinkDialogProvider>
                              <RecoveryContinuityProvider>
                                <AppContent initData={initData} />
                                {/* Catches every phrase that was minted but never
                                    confirmed — reload, crash, or a dialog that
                                    never got the chance to render. Must live
                                    INSIDE HttpClientProvider: it rotates the key
                                    through the http client, and `useHttpClient`
                                    throws outside its provider.

                                    NOT rendered while the migration dialog is
                                    showing a phrase. Both read the same pending
                                    flag, and the migration marks it the moment
                                    it mints — but this subtree only mounts once
                                    `initData` resolves, which races the
                                    fire-and-forget `runEncryptionInit`. Lose
                                    that race and the prompt mounts with the
                                    flag already set and tells the user the
                                    phrase "was never saved" on top of the
                                    dialog displaying it. The prompt's own
                                    mount-time snapshot cannot see this — only
                                    the parent holding both can. */}
                                {migrationRecoveryKey == null && <UnsavedRecoveryPhrasePrompt />}
                              </RecoveryContinuityProvider>
                            </ExternalLinkDialogProvider>
                          </ContentViewProvider>
                        </HapticsProvider>
                      </MCPProvider>
                    </ProxyFetchProvider>
                  </PostHogProvider>
                </SignInModalProvider>
              </AuthProvider>
            </HttpClientProvider>
          </DatabaseProvider>
        </QueryClientProvider>
      </PowerSyncContext.Provider>
    )
  }

  return (
    // The source locale is activated synchronously in src/i18n, so the
    // provider never blocks first paint waiting for a catalog chunk.
    <I18nProvider i18n={i18n}>
      <ThemeProvider>
        <LazyMotion features={loadMotionFeatures} strict>
          {renderAppContent()}
          <WindowControls />
          {/* Seamless v1→v2 migration completed at init — show the new recovery
              phrase once. Blocked while the upgrade screen owns the viewport; the
              phrase is not lost in that case, because the mint marked it pending
              and `UnsavedRecoveryPhrasePrompt` picks it up once the app is usable. */}
          <MigrationRecoveryKeyDialog
            open={migrationRecoveryKey != null && !upgradeRequired}
            recoveryKey={migrationRecoveryKey ?? ''}
            onDone={clearMigrationRecoveryKey}
          />
        </LazyMotion>
      </ThemeProvider>
    </I18nProvider>
  )
}
