/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Every synced table must be covered by `encryptedColumnsMap` (C1). **Claim: no
 * synced table's user content may sync unmapped, i.e. in plaintext.**
 *
 * The forward oracle (`expectEncryptedColumnsMapMatchesSchema`) and the plaintext
 * scans look only at mapped columns, so they miss a synced table that the map
 * leaves out. The `agents` table once synced in plaintext that way.
 * `findUnmappedSyncedTables` checks the other direction, from the schema to the map.
 *
 * It compares `powersyncTableNames` with `encryptedColumnsMap` and needs no database.
 * A new synced table needs an entry in the map, or in `syncedTablesWithoutUserContent`
 * when it holds nothing a user wrote.
 */

import { expect, test } from '../fixtures'
import { findUnmappedSyncedTables } from '../oracles'

test('every synced table is covered by encryptedColumnsMap', () => {
  // Surfaces the offending table names in the report when this trips.
  expect(findUnmappedSyncedTables()).toEqual([])
})
