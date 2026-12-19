/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createContext, useContext, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, type Location } from 'react-router'
import { isSettingsPath, settingsHomePath } from './settings-sections'

/** History state an "open Settings" navigation carries: the page Settings opened over. */
export type SettingsLocationState = { backgroundLocation?: Location }

type SettingsLocations = {
  /** What the app shell renders: the real location, or the page under Settings while it is open. */
  appLocation: Location
  /** The real location while it is a `/settings` URL, otherwise null. */
  settingsLocation: Location | null
}

const newChatLocation: Location = {
  pathname: '/chats/new',
  search: '',
  hash: '',
  state: null,
  key: 'settings-fallback',
}

const SettingsLocationContext = createContext<SettingsLocations | null>(null)

/**
 * Routes that render outside the app shell (OAuth and auth callbacks, sign-in, invite and error pages).
 * Only the shell mounts the Settings overlay, so none of these can sit underneath it.
 */
const standaloneRoutes = [
  '/oauth',
  '/auth',
  '/device',
  '/invite',
  '/sso-redirect',
  '/sso-error',
  '/sign-in',
  '/waitlist',
  '/signed-out',
  '/account-deleted',
  '/device-revoked',
  '/not-found',
]

export const canHostSettings = (pathname: string) =>
  !standaloneRoutes.some((route) => pathname === route || pathname.startsWith(`${route}/`))

/**
 * Splits the URL into the app page to render and, on `/settings/*`, the Settings modal over it.
 *
 * The page underneath is the one Settings was opened over (`backgroundLocation` in history
 * state), else the last non-settings page seen this session (a plain link to a settings URL),
 * else a new chat (a cold load of `/settings/...`). Keeping it means the chat stays mounted
 * while Settings is open.
 */
export const useSettingsLocations = (): SettingsLocations => {
  const location = useLocation()
  const inSettings = isSettingsPath(location.pathname)
  // A callback page that hands off to Settings (an OAuth return) must not become the page underneath it.
  const isHost = !inSettings && canHostSettings(location.pathname)
  const [lastAppLocation, setLastAppLocation] = useState<Location | null>(isHost ? location : null)
  if (isHost && location !== lastAppLocation) {
    setLastAppLocation(location)
  }
  if (!inSettings) {
    return { appLocation: location, settingsLocation: null }
  }
  const state = location.state as SettingsLocationState | null
  return {
    appLocation: state?.backgroundLocation ?? lastAppLocation ?? newChatLocation,
    settingsLocation: location,
  }
}

export const SettingsLocationProvider = ({ value, children }: { value: SettingsLocations; children: ReactNode }) => (
  <SettingsLocationContext.Provider value={value}>{children}</SettingsLocationContext.Provider>
)

/** The locations computed by `useSettingsLocations` at the router root. */
export const useSettingsLocationContext = () => {
  const value = useContext(SettingsLocationContext)
  if (!value) {
    throw new Error('useSettingsLocationContext must be used inside SettingsLocationProvider')
  }
  return value
}

/**
 * Opens Settings over the current page. Call it from the app shell, where `useLocation` is the
 * page Settings should return to.
 */
export const useOpenSettings = () => {
  const navigate = useNavigate()
  const location = useLocation()
  return (path: string = settingsHomePath) => {
    const state: SettingsLocationState = { backgroundLocation: location }
    navigate(path, { state })
  }
}

/** Only the page Settings opened over; one-shot page intents in the same state are left behind. */
const keepBackground = (state: SettingsLocationState | null): SettingsLocationState => ({
  backgroundLocation: state?.backgroundLocation,
})

/**
 * Moves between a Settings section's list and its item pages (`/settings/models/:id` and the like).
 * Like a section switch it replaces the history entry, so Back and Close still leave Settings in one
 * step.
 */
export const useSettingsItemNavigation = () => {
  const navigate = useNavigate()
  const location = useLocation()
  return (path: string) =>
    navigate(path, { replace: true, state: keepBackground(location.state as SettingsLocationState | null) })
}

/**
 * Navigation inside the open modal. Section switches replace the history entry, so Back leaves
 * Settings in one step; closing pops the entry that opened it, or replaces the URL with the page
 * underneath when Settings was reached by a link or a cold load.
 */
export const useSettingsModalNavigation = () => {
  const navigate = useNavigate()
  const location = useLocation()
  const { appLocation } = useSettingsLocationContext()
  const state = location.state as SettingsLocationState | null

  const goToSection = (path: string) => navigate(path, { replace: true, state: keepBackground(state) })

  const close = () => {
    if (state?.backgroundLocation) {
      navigate(-1)
      return
    }
    navigate(appLocation, { replace: true })
  }

  return { goToSection, close }
}
