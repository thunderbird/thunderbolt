/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** `%`, `_` and `\` match literally in a substring search. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, (character) => `\\${character}`)
