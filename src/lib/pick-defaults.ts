/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type ImageSupport, type SharedModel } from '@shared/models'
import type { AppConfig } from '@/api/config-store'

export type ModelsDefaults = {
  version: number
  data: readonly SharedModel[]
  imageSupport: Readonly<Record<string, ImageSupport>>
}

type ServerModelsDefaults = Pick<
  NonNullable<NonNullable<AppConfig['defaults']>['models']>,
  'version' | 'data' | 'imageSupport'
>

/**
 * The models payload the backend shipped on `/config`, or `null` when there is
 * none (Local mode, offline first launch, a failed read). The device has no
 * bundled lineup, so `null` means reconcile leaves models alone. Ordering is
 * the account's version marker's job, not this function's.
 */
export const pickModelsDefaults = (server: ServerModelsDefaults | undefined): ModelsDefaults | null => {
  if (!server || !Number.isFinite(server.version) || !Array.isArray(server.data)) {
    return null
  }
  // Backends that predate the map omit it; its models then fall back to the generic rules and detection.
  return { version: server.version, data: server.data, imageSupport: server.imageSupport ?? {} }
}
