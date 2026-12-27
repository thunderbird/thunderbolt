/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { msg } from '@lingui/core/macro'
import { useLocalProviders } from '@/hooks/use-local-providers'
import { isTauri } from '@/lib/platform'

export const memoryProvidersUnavailableMessage = msg`To use a memory provider in the browser, sign in to a Thunderbolt account or use the desktop or mobile app.`

/**
 * Whether memory providers are off on this device. Without a server, the web app calls providers
 * straight from the browser (the rule `createProxyFetch` follows), and every memory provider's
 * server rejects browser origins for OAuth or MCP.
 */
export const useMemoryProvidersUnavailable = (): boolean => {
  const localProviders = useLocalProviders()
  return localProviders && !isTauri()
}
