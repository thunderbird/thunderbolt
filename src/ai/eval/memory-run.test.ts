/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { runMemorySamples } from './memory-trials'
import { fixtureTrial } from './test-fixtures'
import type { ExecutionStatus } from './types'

test('replaces judge and provider errors while counting completed failures toward the sample size', async () => {
  const statuses: ExecutionStatus[] = ['judge_error', 'completed', 'infra_error', 'completed', 'completed']
  const indices: number[] = []
  await runMemorySamples(3, async (index) => {
    indices.push(index)
    return fixtureTrial(undefined, index, false, statuses.shift())
  })
  expect(indices).toEqual([0, 0, 1, 1, 2])
})

test('a persistent outage leaves the first sample unfinished', async () => {
  const indices: number[] = []
  await runMemorySamples(3, async (index) => {
    indices.push(index)
    return fixtureTrial(undefined, index, false, 'infra_error')
  })
  expect(indices).toEqual([0, 0, 0])
})

test('a later judge error cannot erase a proven failure', async () => {
  const indices: number[] = []
  await runMemorySamples(2, async (index) => {
    indices.push(index)
    const trial = fixtureTrial(undefined, index, false, 'judge_error')
    trial.attempts[0].provenFailure = true
    return trial
  })
  expect(indices).toEqual([0, 1])
})

test('honors a retry delay beyond the runner wait window', async () => {
  const indices: number[] = []
  await runMemorySamples(3, async (index) => {
    indices.push(index)
    const trial = fixtureTrial(undefined, index, false, 'infra_error')
    trial.attempts[0].retryDecision = 'not_retried_delay_over_window'
    return trial
  })
  expect(indices).toEqual([0])
})

test('memory eval binds custom-server credentials under plain Bun before rejecting unknown filters', async () => {
  const child = Bun.spawn(['bun', 'run', 'eval:memory'], {
    cwd: join(import.meta.dir, '../../..'),
    env: {
      ...process.env,
      EVAL_CLOUD_URL: 'http://localhost:8006/v1',
      EVAL_AUTH_TOKEN: 'invented-eval-token',
      EVAL_MODELS: 'missing-model',
      EVAL_ANONYMOUS_AUTH: '0',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code).toBe(2)
  expect(stderr).toContain('Unknown memory eval filters')
  expect(stderr).not.toContain('selected server changed')
  expect(stderr).not.toContain('storage is currently unavailable')
  expect(stdout + stderr).not.toContain('invented-eval-token')
}, 30_000)
