/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isAndroidPlatform } from '@/lib/platform'

/**
 * Whether the browser panel draws the touch layout (top bar, tab sheet, floating banners) in place of the desktop tab
 * strip and address row. The one place to widen once iOS has its own design.
 */
export const usesMobileBrowserChrome = (): boolean => isAndroidPlatform()
