/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/** A safe-to-display export validation error; never include conversation content in its message. */
export class ConversationImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConversationImportError'
  }
}
