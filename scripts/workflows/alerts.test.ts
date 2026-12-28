/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { evaluate, loadWorkflow } from './workflow-file'

type Job = { needs?: string | string[]; if?: string; uses?: string; with?: { conclusion: string } }

/** Every job that calls the alert workflow, with the names of the jobs it reports on. */
const alerts = readdirSync(join(import.meta.dir, '../../.github/workflows'))
  .filter((file) => file.endsWith('.yml'))
  .flatMap((file) => {
    const { name, jobs } = loadWorkflow<{ name: string; jobs: Record<string, Job> }>(file)
    return Object.values(jobs)
      .filter((job) => job.uses === './.github/workflows/notify-on-failure.yml')
      .map((job) => ({ file, name, needs: [job.needs ?? []].flat(), if: job.if ?? '', with: job.with }))
  })

describe.each(alerts)('$file alert', ({ file, name, needs, if: condition, with: inputs }) => {
  /** The conclusion sent to the alert script when `job` ends with `result` on main, or null when no alert runs. */
  const alert = (job: string, result: string, cancelled = false): string | null => {
    const context = {
      'github.event_name': file === 'e2e.yml' ? 'push' : 'schedule',
      'github.ref': 'refs/heads/main',
      'github.workflow': name,
      ...Object.fromEntries(needs.map((need) => [`needs.${need}.result`, need === job ? result : 'success'])),
      'cancelled()': cancelled,
    }
    return evaluate(condition, context) ? evaluate(inputs?.conclusion ?? '', context) : null
  }

  it.each(needs)('reports a failure or a timeout of %s', (job) => {
    expect(alert(job, 'failure')).toBe('failure')
    // GitHub reports a job that ran past its timeout as cancelled.
    expect(alert(job, 'cancelled')).toBe('failure')
  })

  it.each(needs)('stays quiet when the whole run was cancelled during %s', (job) => {
    expect(alert(job, 'cancelled', true)).toBeNull()
  })
})
