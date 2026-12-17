/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { DrizzleQueryError } from 'drizzle-orm/errors'

/**
 * An error safe to log from code that handles saved keys. Drizzle's query errors put the bound parameters in their
 * message and on `params`, so a failed write of a secret row would print the key; only the query and the database's
 * own error are kept.
 */
export const loggableError = (error: unknown): unknown =>
  error instanceof DrizzleQueryError ? { name: 'DrizzleQueryError', query: error.query, cause: error.cause } : error
