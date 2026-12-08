/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Context-window sizes a user supplies for an OpenAI-compatible endpoint, which
 * reports none of its own. Compaction sizes its trigger from this value, so an
 * unset window falls back to the shared 128K default.
 */

/**
 * The smallest window compaction can work in. Pi keeps 4,096 tokens free when it
 * sizes a reply, and the summary needs room of its own, so a smaller window
 * leaves the model one output token long before the conversation fills it.
 */
export const minContextWindow = 16_384

/** Whether a value is a usable context window: a whole number of tokens, at least {@link minContextWindow}. */
export const isContextWindow = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minContextWindow

/**
 * Parse a typed context window, accepting `_` or `,` digit separators (`32_768`, `32,768`).
 *
 * @returns the token count, or `null` when the text is not a whole number of at least {@link minContextWindow}
 */
export const parseContextWindow = (text: string): number | null => {
  const digits = text.trim().replace(/[_,]/g, '')
  if (!/^\d+$/.test(digits)) return null
  const value = Number(digits)
  return isContextWindow(value) ? value : null
}
