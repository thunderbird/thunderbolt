/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** Clamps the model's requested result count to 1–20; 20 is Brave's maximum, applied to every provider alike. A
 *  missing, zero or NaN count means the default of 10. */
export const clampResultCount = (maxResults: number | undefined): number =>
  Math.min(20, Math.max(1, Math.floor(maxResults || 10)))

/** Clamps requested page text to 1–64,000 characters (16,000 by default), so one page cannot crowd out a turn. */
export const clampContentLength = (maxLength: number | undefined): number =>
  Math.min(64_000, Math.max(1, Math.floor(maxLength ?? 16_000)))
