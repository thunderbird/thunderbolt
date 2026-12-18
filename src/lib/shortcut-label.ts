/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { getWebOsPlatform, isMacDesktop } from '@/lib/platform'

/**
 * A Command/Control shortcut written the way the platform writes it: `⌘K` on macOS, `Ctrl+K`
 * elsewhere.
 */
export const shortcutLabel = (key: string) =>
  isMacDesktop() || getWebOsPlatform() === 'macos' ? `⌘${key}` : `Ctrl+${key}`
