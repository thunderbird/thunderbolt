/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Backend base URL, matching the app's `VITE_THUNDERBOLT_CLOUD_URL`. `host_permissions` in the manifest must cover it. */
export const cloudUrl = import.meta.env.VITE_THUNDERBOLT_CLOUD_URL ?? 'http://localhost:8000/v1'

export const appVersion = __APP_VERSION__

/** DeepSeek V4.1 Flash, the managed confidential model served through Tinfoil (see `shared/defaults/models.ts`). */
export const modelId = 'deepseek-v4-1-flash'
