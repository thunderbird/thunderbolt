/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  answerApproval,
  approvalTimeoutMs,
  denyCooldownMs,
  getPendingApproval,
  resetDenyCooldown,
  requestApproval,
  subscribe,
  type SetTimer,
} from './remote-approvals'

const manualTimer = () => {
  const fired: { callback: () => void; ms: number; cancelled: boolean }[] = []
  const setTimer: SetTimer = (callback, ms) => {
    const entry = { callback, ms, cancelled: false }
    fired.push(entry)
    return () => void (entry.cancelled = true)
  }
  return { fired, setTimer }
}

afterEach(() => {
  const nodeId = getPendingApproval()
  if (nodeId) {
    answerApproval(nodeId, false)
  }
  resetDenyCooldown()
})

describe('requestApproval', () => {
  it('shares the prompt for the same node and answers both callers', async () => {
    const { setTimer } = manualTimer()
    const signal = new AbortController().signal
    const first = requestApproval('a', signal, setTimer)
    const second = requestApproval('a', signal, setTimer)
    expect(getPendingApproval()).toBe('a')
    answerApproval('a', true)
    expect(await first).toBe('allowed')
    expect(await second).toBe('allowed')
    expect(getPendingApproval()).toBeNull()
  })

  it('answers busy for a different node while one is pending', async () => {
    const { setTimer } = manualTimer()
    const signal = new AbortController().signal
    void requestApproval('a', signal, setTimer)
    expect(await requestApproval('b', signal, setTimer)).toBe('busy')
    expect(getPendingApproval()).toBe('a')
  })

  it('denies on timeout', async () => {
    const { fired, setTimer } = manualTimer()
    const result = requestApproval('a', new AbortController().signal, setTimer)
    expect(fired[0].ms).toBe(approvalTimeoutMs)
    fired[0].callback()
    expect(await result).toBe('denied')
    expect(getPendingApproval()).toBeNull()
  })

  it('denies on abort and cancels the timer', async () => {
    const { fired, setTimer } = manualTimer()
    const controller = new AbortController()
    const result = requestApproval('a', controller.signal, setTimer)
    controller.abort()
    expect(await result).toBe('denied')
    expect(fired[0].cancelled).toBe(true)
    expect(getPendingApproval()).toBeNull()
  })

  it('denies at once when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    expect(await requestApproval('a', controller.signal)).toBe('denied')
    expect(getPendingApproval()).toBeNull()
  })

  it('answerApproval denies, and notifies subscribers', async () => {
    const { setTimer } = manualTimer()
    let notified = 0
    const unsubscribe = subscribe(() => void notified++)
    const result = requestApproval('a', new AbortController().signal, setTimer)
    answerApproval('a', false)
    expect(await result).toBe('denied')
    expect(notified).toBe(2)
    unsubscribe()
  })

  it('refuses a just-denied node without a prompt until the cooldown is reset', async () => {
    const { setTimer } = manualTimer()
    const signal = new AbortController().signal
    const first = requestApproval('a', signal, setTimer)
    answerApproval('a', false)
    expect(await first).toBe('denied')

    expect(await requestApproval('a', signal, setTimer)).toBe('denied')
    expect(getPendingApproval()).toBeNull()

    resetDenyCooldown()
    void requestApproval('a', signal, setTimer)
    expect(getPendingApproval()).toBe('a')
  })

  it('ignores an answer for a node other than the pending one', async () => {
    const { setTimer } = manualTimer()
    const result = requestApproval('a', new AbortController().signal, setTimer)
    answerApproval('b', true)
    expect(getPendingApproval()).toBe('a')
    answerApproval('a', true)
    expect(await result).toBe('allowed')
  })

  it('lets an expired denial prompt again after another node is denied', async () => {
    const { setTimer } = manualTimer()
    const signal = new AbortController().signal
    const realNow = Date.now
    let time = 0
    Date.now = () => time
    const first = requestApproval('a', signal, setTimer)
    answerApproval('a', false)
    await first
    time = denyCooldownMs + 1
    const second = requestApproval('b', signal, setTimer)
    answerApproval('b', false)
    await second
    void requestApproval('a', signal, setTimer)
    expect(getPendingApproval()).toBe('a')
    Date.now = realNow
  })

  it('does not put a timed-out node in cooldown, nor block other nodes', async () => {
    const { fired, setTimer } = manualTimer()
    const signal = new AbortController().signal
    const first = requestApproval('a', signal, setTimer)
    fired[0].callback()
    expect(await first).toBe('denied')
    void requestApproval('a', signal, setTimer)
    expect(getPendingApproval()).toBe('a')
    answerApproval('a', false)
    void requestApproval('b', signal, setTimer)
    expect(getPendingApproval()).toBe('b')
  })
})
