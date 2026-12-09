/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Whether this process's agent session has done anything a restart would repeat or lose. The update
 * offer re-runs the original command only while it has not: once a tool has run (a file edit, a
 * shell command) or a turn has completed (a conversation to keep), restarting would redo that work
 * or silently drop it, so the CLI updates without restarting instead.
 */

import type { AgentHarnessEvent } from '@earendil-works/pi-agent-core'
import type { HarnessRuntime } from '../provider-runtime/types.ts'

let progressed = false

/** Whether a tool has run or a turn has completed in this process. */
export const hasSessionProgress = (): boolean => progressed

/** @internal Clears the process flag between tests. */
export const resetSessionProgressForTesting = (): void => {
  progressed = false
}

/** Marks progress on the first event that a restart would repeat or lose. */
const recordProgress = (event: AgentHarnessEvent): void => {
  if (event.type === 'tool_execution_start') progressed = true
  if (event.type === 'turn_end' && !('stopReason' in event.message && event.message.stopReason === 'error')) {
    progressed = true
  }
}

/**
 * Records session progress from a harness for the rest of the process.
 *
 * @returns the unsubscribe function
 */
export const trackSessionProgress = (harness: Pick<HarnessRuntime, 'subscribe'>): (() => void) =>
  harness.subscribe(recordProgress)
