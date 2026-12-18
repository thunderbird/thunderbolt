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

/** In every {@link ContextWindowTooSmallError} message, which reaches the app as plain text. */
export const contextWindowTooSmallMarker = 'is too small for the instructions and tools'

/**
 * The system prompt and tool schemas leave no room for a summary and the recent
 * messages, so compaction could never bring the context under its threshold.
 * A larger model or fewer tools fixes it; retrying does not.
 */
export class ContextWindowTooSmallError extends Error {
  constructor(contextWindow: number, overheadTokens: number, minimumWindow: number) {
    super(
      `This model's context window of ${contextWindow} tokens ${contextWindowTooSmallMarker} ` +
        `(about ${overheadTokens} tokens). Choose a model with a window of at least ${minimumWindow} tokens, ` +
        'or turn off some tools.',
    )
    this.name = 'ContextWindowTooSmallError'
  }
}
