/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export const completedUsage = {
  input_tokens: 3725,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 29,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 3754,
}

/** A usage in a shape the wrapper does not know: a count that is text. */
export const malformedUsage = { input_tokens: 'many', output_tokens: 29, total_tokens: 3754 }

/** The closing `delta` frame of a Haystack chat turn: empty text, and the generator's usage under `meta.response`. */
export const completedDeltaFrame = (
  usage: typeof completedUsage | typeof malformedUsage = completedUsage,
  text = '',
) => ({
  query_id: 'query-1',
  type: 'delta',
  finish_reason: 'stop',
  delta: {
    text,
    meta: { type: 'response.completed', response: { model: 'model-1', status: 'completed', usage } },
  },
})
