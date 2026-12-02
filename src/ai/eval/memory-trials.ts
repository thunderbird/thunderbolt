/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { trialVerdict } from './stats'
import type { EvalTrial } from './types'

/** Give an unfinished sample up to two more trials on fresh databases. */
export const runMemorySamples = async (samples: number, run: (index: number) => Promise<EvalTrial>) => {
  for (let index = 0; index < samples; index++) {
    for (let retry = 0; ; retry++) {
      const trial = await run(index)
      if (trialVerdict(trial) !== 'error') {
        break
      }
      if (retry === 2 || trial.attempts.at(-1)?.retryDecision === 'not_retried_delay_over_window') {
        return
      }
    }
  }
}
