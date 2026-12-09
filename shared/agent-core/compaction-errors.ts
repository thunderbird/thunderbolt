/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * A compaction asked for before the conversation has anything to summarize: an answer for the user, not a failure.
 *
 * Kept free of runtime imports so the app can recognize it without bundling the engine.
 */
export class NothingToCompactError extends Error {
  constructor() {
    super('Nothing to compact yet')
    this.name = 'NothingToCompactError'
  }
}
