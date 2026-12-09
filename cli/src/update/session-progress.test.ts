/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, test } from 'bun:test'
import type { AgentHarnessEvent } from '@earendil-works/pi-agent-core'
import { hasSessionProgress, resetSessionProgressForTesting, trackSessionProgress } from './session-progress.ts'

/** A harness whose events the test emits by hand. */
const fakeHarness = () => {
  const listeners = new Set<(event: AgentHarnessEvent) => void>()
  return {
    subscribe: (listener: (event: AgentHarnessEvent) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit: (event: unknown) => {
      for (const listener of listeners) listener(event as AgentHarnessEvent)
    },
  }
}

const toolStarted = { type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {} }
const turnEnded = (stopReason: string) => ({
  type: 'turn_end',
  message: { role: 'assistant', stopReason },
  toolResults: [],
})

afterEach(resetSessionProgressForTesting)

describe('trackSessionProgress', () => {
  test('starts with no progress', () => {
    trackSessionProgress(fakeHarness())

    expect(hasSessionProgress()).toBe(false)
  })

  test('counts a tool that started running', () => {
    const harness = fakeHarness()
    trackSessionProgress(harness)

    harness.emit(toolStarted)

    expect(hasSessionProgress()).toBe(true)
  })

  test('counts a turn that completed', () => {
    const harness = fakeHarness()
    trackSessionProgress(harness)

    harness.emit(turnEnded('stop'))

    expect(hasSessionProgress()).toBe(true)
  })

  test('ignores a turn that failed, such as the rejected request itself', () => {
    const harness = fakeHarness()
    trackSessionProgress(harness)

    harness.emit({ type: 'turn_start' })
    harness.emit(turnEnded('error'))

    expect(hasSessionProgress()).toBe(false)
  })

  test('stops tracking after unsubscribing', () => {
    const harness = fakeHarness()
    const unsubscribe = trackSessionProgress(harness)

    unsubscribe()
    harness.emit(toolStarted)

    expect(hasSessionProgress()).toBe(false)
  })
})
