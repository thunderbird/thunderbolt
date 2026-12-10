/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { version } from '@tauri-apps/plugin-os'
import { getPlatform, isDesktop } from '@/lib/platform'

/**
 * Oldest macOS major whose WebKit still gets Safari security releases (Safari 27.2 covers
 * Sequoia and Tahoe). Mirrors `OLDEST_PATCHED_MACOS_MAJOR` in `src-tauri/src/engine_support.rs`;
 * see "Browser panel engine cutoff" in docs/internals/architecture/tauri-shell.md before changing either.
 */
export const oldestPatchedMacosMajor = 15

/**
 * Oldest WebView2 runtime major Microsoft still patches (Edge Extended Stable). Mirrors
 * `OLDEST_PATCHED_WEBVIEW2_MAJOR` in `src-tauri/src/engine_support.rs`.
 */
export const oldestPatchedWebView2Major = 156

type EngineDeps = {
  getPlatform: typeof getPlatform
  /** The OS version, as `@tauri-apps/plugin-os` reports it (`15.1.0`). */
  osVersion: () => string
  userAgent: () => string
}

const engineDeps: EngineDeps = {
  getPlatform,
  osVersion: version,
  userAgent: () => navigator.userAgent,
}

/** Whether `value`'s leading major version is at least `oldestMajor`. Unreadable versions fail closed. */
const isAtLeast = (value: string | undefined, oldestMajor: number): boolean => {
  const major = Number.parseInt(value ?? '', 10)
  return Number.isInteger(major) && major >= oldestMajor
}

/**
 * True where the system web engine must not render external pages in a preview: Linux, whose
 * WebKitGTK cannot tell which frame sent an IPC message, and macOS or Windows engines that no
 * longer get security updates. The native navigation guard enforces the same rule.
 */
export const previewsBlockedByEngine = (deps: EngineDeps = engineDeps): boolean => {
  switch (deps.getPlatform()) {
    case 'linux':
      return true
    case 'macos':
      return !isAtLeast(deps.osVersion(), oldestPatchedMacosMajor)
    case 'windows':
      return !isAtLeast(/\bEdg\/(\d+)/.exec(deps.userAgent())?.[1], oldestPatchedWebView2Major)
    default:
      return false
  }
}

/**
 * Whether links may open in the in-app browser panel: desktop builds whose engine still gets
 * security updates. Elsewhere links go to the system browser.
 */
export const canUseBrowserPanel = (deps: EngineDeps & { isDesktop: typeof isDesktop } = { ...engineDeps, isDesktop }) =>
  deps.isDesktop() && !previewsBlockedByEngine(deps)
