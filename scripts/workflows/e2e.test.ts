/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { evaluate, loadWorkflow, matchesPaths } from './workflow-file'

const { on, jobs } = loadWorkflow<{
  on: { pull_request: { paths: string[] } }
  jobs: { 'e2e-report': { if: string }; notify: { needs: string[]; if: string; with: { conclusion: string } } }
}>('e2e.yml')

type Results = { e2e?: string; e2ee?: string; report?: string; cancelled?: boolean }

const push = { 'github.event_name': 'push', 'github.ref': 'refs/heads/main' }
const pullRequest = { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/7/merge' }

const contextFor = (event: typeof push, { e2e = 'success', e2ee = 'success', cancelled = false }: Results) => ({
  ...event,
  'needs.e2e.result': e2e,
  'needs.powersync-e2ee.result': e2ee,
  'cancelled()': cancelled,
})

describe('E2E report', () => {
  const reports = (event: typeof push, results: Results) => evaluate(jobs['e2e-report'].if, contextFor(event, results))

  it('is built on every push', () => {
    expect(reports(push, {})).toBe(true)
    expect(reports(push, { e2e: 'failure' })).toBe(true)
  })

  it('is built on a pull request only when a suite failed or timed out', () => {
    expect(reports(pullRequest, {})).toBe(false)
    expect(reports(pullRequest, { e2e: 'failure' })).toBe(true)
    expect(reports(pullRequest, { e2ee: 'cancelled' })).toBe(true)
  })

  it('is not built when no suite ran or the run was cancelled', () => {
    expect(reports(pullRequest, { e2e: 'skipped', e2ee: 'skipped' })).toBe(false)
    expect(reports(push, { e2e: 'cancelled', cancelled: true })).toBe(false)
  })
})

describe('E2E alert', () => {
  /** The conclusion sent to the alert script, or null when no alert job runs. */
  const alert = (event: typeof push, results: Results): string | null => {
    const context = { ...contextFor(event, results), 'needs.e2e-report.result': results.report ?? 'success' }
    return evaluate(jobs.notify.if, context) ? evaluate(jobs.notify.with.conclusion, context) : null
  }

  it('waits for every other job, so a new suite cannot fail unnoticed', () => {
    expect(['notify', ...jobs.notify.needs].sort()).toEqual(Object.keys(jobs).sort())
  })

  it('reports a failure or a timeout in either suite', () => {
    expect(alert(push, { e2e: 'failure' })).toBe('failure')
    expect(alert(push, { e2ee: 'failure' })).toBe('failure')
    expect(alert(push, { e2e: 'cancelled' })).toBe('failure')
    expect(alert(push, { e2ee: 'cancelled' })).toBe('failure')
    expect(alert(push, { report: 'failure' })).toBe('failure')
  })

  it('reports a recovery only when every job passed', () => {
    expect(alert(push, {})).toBe('success')
    expect(alert(push, { e2e: 'skipped', e2ee: 'skipped', report: 'skipped' })).toBeNull()
  })

  it('stays quiet when the run was cancelled or is not on main', () => {
    expect(alert(push, { e2e: 'cancelled', cancelled: true })).toBeNull()
    expect(alert(pullRequest, { e2e: 'failure' })).toBeNull()
  })
})

describe('E2E path gate', () => {
  it.each([
    ['src/app.tsx', true],
    ['shared/i18n/locales.ts', true],
    ['e2e/consumer.spec.ts', true],
    // scripts/e2e-source-modules.ts reads every .ts file in e2e/, unit tests included.
    ['e2e/helpers.test.ts', true],
    ['.github/workflows/e2e.yml', true],
    ['.github/workflows/ci.yml', false],
    ['src/chats/chat-list.test.tsx', false],
    ['backend/src/auth/otp.test.ts', false],
    ['src/components/ui/button.stories.tsx', false],
    ['cli/src/main.ts', false],
    ['crates/thunderbolt-acp-client/src/lib.rs', false],
    ['.agents/skills/thunder-push/SKILL.md', false],
    ['scripts/thunderbot/select.ts', false],
    ['scripts/delta/run.ts', false],
  ])('a pull request that changes only %s runs E2E: %p', (file, runs) => {
    expect(matchesPaths(on.pull_request.paths, file)).toBe(runs)
  })
})
