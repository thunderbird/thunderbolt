/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { runMemorySamples } from './memory-trials'
import { runTrial } from './runner'
import { fixtureAttempt, fixtureScenario, fixtureTrial } from './test-fixtures'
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

test('paces every retry of a persistent 429 until the sample budget runs out', async () => {
  const scenario = fixtureScenario()
  const indices: number[] = []
  const waits: number[] = []
  let executions = 0
  const execute = async () => {
    executions++
    const attempt = fixtureAttempt(scenario, false, 'infra_error')
    attempt.streams[0].httpStatus = 429
    return attempt
  }
  const wait = async (milliseconds: number) => {
    expect(milliseconds).toBe(60000)
    waits.push(executions)
  }
  const run = (index: number) => {
    indices.push(index)
    return runTrial(scenario, index, execute, wait)
  }
  await runMemorySamples(3, run, wait)
  expect(indices).toEqual([0, 0, 0])
  expect(executions).toBe(6)
  expect(waits).toEqual([1, 2, 3, 4, 5])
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

test.each([
  { header: '120', expected: ['trial 0', 'execute', 'execute'] },
  { header: '5', expected: ['trial 0', 'execute', 'execute', 'waited 5000', 'trial 0', 'execute'] },
  { header: undefined, expected: ['trial 0', 'execute', 'execute', 'waited 60000', 'trial 0', 'execute'] },
])('honors a terminal 429 after a connection retry (Retry-After: $header)', async ({ header, expected }) => {
  const scenario = fixtureScenario()
  const connection = fixtureAttempt(scenario, false, 'infra_error')
  connection.error = 'ECONNRESET'
  const limited = fixtureAttempt(scenario, false, 'infra_error')
  limited.error = '429 {"code":"INFERENCE_QUOTA_EXCEEDED","window":"5h"}'
  limited.streams[0].retryAfter = header
  const attempts = [connection, limited, fixtureAttempt(scenario)]
  const events: string[] = []
  const wait = async (milliseconds: number) => {
    await Bun.sleep(1)
    events.push(`waited ${milliseconds}`)
  }
  const execute = async () => {
    events.push('execute')
    return attempts.shift()!
  }
  const run = (index: number) => {
    events.push(`trial ${index}`)
    return runTrial(scenario, index, execute, wait)
  }
  await runMemorySamples(1, run, wait)
  expect(events).toEqual([...expected])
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
