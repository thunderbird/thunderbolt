/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import {
  messageBookkeepingThrottleMs,
  messageRenderThrottleMs,
  smoothStreamWordDelayMs,
  statusOnlyThrottleMs,
} from './chat-throttle'

describe('chat-throttle', () => {
  it('exposes coarser intervals for consumers that need less-frequent updates', () => {
    expect(messageRenderThrottleMs).toBeGreaterThan(0)
    expect(messageBookkeepingThrottleMs).toBeGreaterThanOrEqual(messageRenderThrottleMs)
    expect(statusOnlyThrottleMs).toBeGreaterThan(messageBookkeepingThrottleMs)
  })

  it('releases smoothStream words at least as fast as the render cadence so text advances every paint', () => {
    // A fresh word must be ready each render frame; if words arrived slower than
    // the render throttle, some paints would show no growth and streaming would
    // stutter instead of reading as fluid word-by-word typing.
    expect(smoothStreamWordDelayMs).toBeGreaterThan(0)
    expect(smoothStreamWordDelayMs).toBeLessThanOrEqual(messageRenderThrottleMs)
  })
})
