/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/// <reference types="vite/client" />

declare const __APP_VERSION__: string

/** The build's target browser, fixed at build time so the other browser's branch is dropped. */
declare const __BROWSER__: 'chrome' | 'firefox' | 'safari'

/** The one Firefox-only API the extension calls; `@types/chrome` has no `sidebarAction`. */
declare const browser: { sidebarAction: { open: () => Promise<void> } }
