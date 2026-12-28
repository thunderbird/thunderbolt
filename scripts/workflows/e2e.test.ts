/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { evaluate, loadWorkflow } from './workflow-file'

const { jobs } = loadWorkflow<{
  jobs: { notify: { needs: string[]; if: string; with: { conclusion: string } } }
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
