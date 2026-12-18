/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { IconTile } from '@/components/settings/icon-tile'
import type { SearchProvider } from '@/integrations/standalone-search/providers'
import { ProviderConnectionIcon } from '@/settings/connections/provider-connection-icon'

/** Official search provider marks in their brand colors. */
export const SearchProviderIconTile = ({ provider }: { provider: SearchProvider }) => (
  <IconTile>
    <ProviderConnectionIcon provider={provider} />
  </IconTile>
)
