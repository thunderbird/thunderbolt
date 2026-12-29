/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { parseTestScript, rerunShards, selectChangedTests, shardLine } from './rerun-changed-tests'

const changed = [
  'src/chats/chat-list.test.tsx',
  'admin/screens/members/members-page.test.tsx',
  'src/chats/chat-list.tsx',
  'src/office/office-script-excel.test.ts',
  'shared/defaults/models.test.ts',
  'shared/agent-core/src/loop.test.ts',
  'scripts/thunderbot/select.test.ts',
  'deploy/config/nginx.test.ts',
  'deploy/config/marketing-nginx.test.ts',
  '.github/scripts/post-pr-metrics.test.js',
  '.github/qa/scripts/legs.test.ts',
  '.github/qa/scripts/legs.ts',
  'e2e/helpers.test.ts',
  'e2e/oidc-login.spec.ts',
  'backend/src/auth/otp.test.ts',
  'backend/src/proxy/ws-e2e.test.ts',
  'cli/src/main.test.ts',
  'docs/README.md',
]

const noLimit = ['--timeout', '3600000']
const onWorkers = (count: number) => [...noLimit, `--parallel=${count}`, '--no-isolate']

describe('parseTestScript', () => {
  it('reads cwd, timeout, path arguments and ignore patterns from each bun test invocation', () => {
    const script =
      "bun test --cwd=src --timeout 3600000 --rerun-each ${RERUN_EACH:-1} --parallel=4 --no-isolate --path-ignore-patterns='office/office-script-*.test.ts' && " +
      'bun test shared/*.test.ts scripts/thunderbot/ ./.github/scripts/a.test.js --randomize && ' +
      'bun test --cwd=e2e helpers.test.ts --timeout 5000'
    expect(parseTestScript(script)).toEqual([
      {
        cwd: 'src',
        flags: onWorkers(4),
        include: ['src/**/*.test.{ts,tsx,js,mjs}'],
        exclude: ['src/office/office-script-*.test.ts'],
      },
      {
        cwd: '.',
        flags: [],
        include: ['shared/*.test.ts', 'scripts/thunderbot/**/*.test.{ts,tsx,js,mjs}', '.github/scripts/a.test.js'],
        exclude: [],
      },
      { cwd: 'e2e', flags: ['--timeout', '5000'], include: ['e2e/helpers.test.ts'], exclude: [] },
    ])
  })
})

describe('selectChangedTests', () => {
  it('groups frontend tests by the cwd their suite runs from, leaving other suites out', () => {
    expect(selectChangedTests(changed, 'frontend')).toEqual([
      { cwd: 'src', flags: onWorkers(4), files: ['chats/chat-list.test.tsx'] },
      { cwd: 'admin', flags: onWorkers(4), files: ['screens/members/members-page.test.tsx'] },
      {
        cwd: '.',
        flags: noLimit,
        files: [
          'shared/defaults/models.test.ts',
          'scripts/thunderbot/select.test.ts',
          '.github/scripts/post-pr-metrics.test.js',
        ],
      },
      { cwd: 'e2e', flags: noLimit, files: ['helpers.test.ts'] },
    ])
  })

  it('skips test files that test:ci does not run', () => {
    const outside = [
      'scripts/performance/harness.test.ts',
      'e2e/keycloak/load.test.ts',
      'deploy/config/marketing-nginx.test.ts',
      'shared/reasoning-effort.test.tsx',
    ]
    expect(selectChangedTests(outside, 'frontend')).toEqual([])
  })

  it('selects only the nginx test for the Docker-backed step', () => {
    expect(selectChangedTests(changed, 'docker')).toEqual([
      { cwd: '.', flags: noLimit, files: ['deploy/config/nginx.test.ts'] },
    ])
  })

  it('selects only the Office script suites for the office job', () => {
    expect(selectChangedTests(changed, 'office')).toEqual([
      { cwd: 'src', flags: onWorkers(3), files: ['office/office-script-excel.test.ts'] },
    ])
  })

  it('excludes the segregated WebSocket suites from the backend re-run', () => {
    expect(selectChangedTests(changed, 'backend')).toEqual([
      { cwd: 'backend', flags: noLimit, files: ['src/auth/otp.test.ts'] },
    ])
  })

  it("selects only the QA script tests for the QA job, with that suite's 20 second limit", () => {
    expect(selectChangedTests(changed, 'qa')).toEqual([
      { cwd: '.github/qa/scripts', flags: ['--timeout', '20000'], files: ['legs.test.ts'] },
    ])
  })

  it('returns no groups when no test file changed', () => {
    expect(selectChangedTests(['src/chats/chat-list.tsx', 'docs/README.md'], 'frontend')).toEqual([])
  })
})

it('splits only multi-file backend repeats across two processes', () => {
  const files = ['src/auth/otp.test.ts', 'src/waitlist/routes.test.ts']
  const backend = { cwd: 'backend', files, flags: noLimit }
  expect(rerunShards(backend)).toEqual(['1/2', '2/2'])
  expect(rerunShards({ ...backend, files: files.slice(0, 1) })).toEqual([])
  expect(rerunShards({ cwd: 'src', files, flags: onWorkers(4) })).toEqual([])
})

it('identifies interleaved files and leaves Actions error annotations intact', () => {
  const error = '::error file=src/auth/otp.test.ts,line=12::Expected 200'
  expect(shardLine('1/2', '::group::src/auth/otp.test.ts')).toBe('[1/2] src/auth/otp.test.ts')
  expect(shardLine('2/2', '(fail) sends email')).toBe('[2/2] (fail) sends email')
  expect(shardLine('1/2', error)).toBe(error)
  expect(shardLine('2/2', '::endgroup::')).toBeUndefined()
})
