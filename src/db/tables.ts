/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { UIMessageMetadata } from '@/types'
import type { WidgetCacheData } from '@/widgets'

export * from '../../shared/sync/tables'

declare module '../../shared/sync/tables' {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions
  interface ChatMessageJsonTypes {
    cache: Record<string, WidgetCacheData>
    metadata: UIMessageMetadata
  }
}
