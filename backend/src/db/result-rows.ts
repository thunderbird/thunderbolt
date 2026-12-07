/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** A raw query's rows: postgres-js answers an array, PGlite an object holding `rows`. */
export const resultRows = <Row = unknown>(result: unknown): Row[] =>
  Array.isArray(result) ? result : (result as { rows: Row[] }).rows
