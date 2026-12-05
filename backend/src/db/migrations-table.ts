/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Where Drizzle records the migrations it applied: its defaults, named here because `runMigrations`
 * writes this table and the admin server reads it to wait for them. A deployment that migrates with
 * another tool must keep it current.
 */
export const migrationsTable = { schema: 'drizzle', table: '__drizzle_migrations' } as const
