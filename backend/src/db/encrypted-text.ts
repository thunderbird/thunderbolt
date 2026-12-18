/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { openSecret, sealSecret } from '@/lib/secret-box'
import { customType } from 'drizzle-orm/pg-core'

/**
 * A text column sealed at rest: values are sealed on write and opened on read, so every Drizzle
 * query (and Better Auth's adapter) sees plaintext while the database holds an envelope. The column
 * stays `text`, and a plaintext value from an older release reads back unchanged. Never compare or
 * filter on it in SQL: the stored value differs on every write.
 */
export const encryptedText = customType<{ data: string; driverData: string }>({
  dataType: () => 'text',
  toDriver: sealSecret,
  fromDriver: openSecret,
})
