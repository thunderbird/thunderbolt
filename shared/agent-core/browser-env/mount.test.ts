/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Tests for the ZenFS mount glue. The only non-trivial behaviors are
 * `mountAgentFs`'s documented invariants: it must NEVER reject (an unusable OPFS
 * has to degrade to in-memory, not get the memoised promise stuck on a
 * rejection), and it must be memoised so repeated harness builds share one
 * global mount instead of reconfiguring the live singleton.
 *
 * We drive the OPFS-present-but-broken branch by installing a `navigator.storage`
 * whose `getDirectory` rejects (the realistic failure shape), assert the code
 * actually attempted OPFS, then assert the catch fell through to memory.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import * as fsp from '@zenfs/core/promises'
import { mountAgentFs, mountInMemoryFs, resetAgentFsMountForTests } from './mount.ts'

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

// `agentFsMount` is a process-global memo. Under `bun test --rerun-each` (the CI
// 5x stability gate) the module is reused across runs, so without this reset the
// first run would settle the memo and every subsequent run would observe the
// cached promise instead of a fresh OPFS attempt.
beforeEach(() => {
  resetAgentFsMountForTests()
})

afterEach(() => {
  if (originalNavigator) {
    Object.defineProperty(globalThis, 'navigator', originalNavigator)
  }
})

describe('mountInMemoryFs', () => {
  it('mounts a usable in-memory filesystem at /', async () => {
    await mountInMemoryFs()
    await fsp.mkdir('/mounttest', { recursive: true })
    await fsp.writeFile('/mounttest/probe.txt', 'ok')
    expect((await fsp.readFile('/mounttest/probe.txt')).toString()).toBe('ok')
    await fsp.rm('/mounttest', { recursive: true, force: true })
  })
})

describe('mountAgentFs', () => {
  it('never opens OPFS when a cloud tab initializes its workspace', async () => {
    const getDirectory = mock(async () => {
      throw new Error('Unexpected OPFS access')
    })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { storage: { getDirectory } },
    })
    expect(await mountAgentFs(true)).toBe('memory')
    expect(await mountAgentFs()).toBe('memory')
    expect(getDirectory).not.toHaveBeenCalled()
  })

  it('attempts OPFS, degrades to "memory" without rejecting when it fails, and memoises (in-flight + settled)', async () => {
    let getDirectoryCalls = 0
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        storage: {
          // Realistic failure shape: a rejected promise (private browsing / quota).
          getDirectory: () => {
            getDirectoryCalls += 1
            return Promise.reject(new Error('OPFS unavailable'))
          },
        },
      },
      configurable: true,
    })

    const first = mountAgentFs()
    const second = mountAgentFs()
    // In-flight memoisation: same promise, so getDirectory is attempted at most once.
    expect(first).toBe(second)

    expect(await first).toBe('memory')
    // The OPFS path was genuinely entered (isOpfsAvailable saw the function), then
    // the rejection was caught — proving fallback, not an unconditional skip.
    expect(getDirectoryCalls).toBe(1)

    // Settled memoisation: a post-resolution call reuses the cached promise too.
    const third = mountAgentFs()
    expect(third).toBe(first)
    expect(await third).toBe('memory')
    expect(getDirectoryCalls).toBe(1)

    // The fallback mount is usable.
    await fsp.writeFile('/agent-probe.txt', 'fallback')
    expect((await fsp.readFile('/agent-probe.txt')).toString()).toBe('fallback')
    await fsp.rm('/agent-probe.txt', { force: true })
  })
})
