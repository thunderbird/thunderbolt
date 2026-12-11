/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { waitForRateLimit } from './runner'
import { trialVerdict } from './stats'
import type { EvalTrial } from './types'

/** Record each trial after deciding whether to replace it on a fresh database. */
export const runMemorySamples = async (
  samples: number,
  run: (index: number) => Promise<EvalTrial>,
  record?: (trial: EvalTrial) => void,
  wait?: (milliseconds: number) => Promise<void>,
) => {
  for (let index = 0; index < samples; index++) {
    for (let retry = 0; ; retry++) {
      const trial = await run(index)
      const unfinished = trialVerdict(trial) === 'error'
      const lastAttempt = trial.attempts.at(-1)
      if (unfinished && retry < 2 && lastAttempt) {
        Object.assign(lastAttempt, await waitForRateLimit(lastAttempt, wait))
      }
      record?.(trial)
      if (!unfinished) {
        break
      }
      if (retry === 2 || lastAttempt?.retryDecision === 'not_retried_delay_over_window') {
        return
      }
    }
  }
}
