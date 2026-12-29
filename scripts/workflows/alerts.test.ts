/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { evaluate, type ExpressionContext, loadWorkflow } from './workflow-file'

type Job = { needs: string | string[]; if: string; uses?: string; with: { conclusion: string } }

/** Every job that calls the alert workflow, with the names of the jobs it reports on. */
const alerts = readdirSync(join(import.meta.dir, '../../.github/workflows'))
  .filter((file) => file.endsWith('.yml'))
  .flatMap((file) => {
    const { name, jobs } = loadWorkflow<{ name: string; jobs: Record<string, Job> }>(file)
    return Object.values(jobs)
      .filter((job) => job.uses === './.github/workflows/notify-on-failure.yml')
      .map((job) => ({ file, name, needs: [job.needs].flat(), job, jobs }))
  })

/** The caller's conclusion, or null when the workflow skips the alert. By default every job passed on main. */
const alert = (file: string, overrides: ExpressionContext = {}): string | null => {
  const caller = alerts.find((a) => a.file === file)
  if (!caller) {
    throw new Error(`Missing alert in ${file}`)
  }
  const { job, name, needs } = caller
  const context = {
    'github.event_name': file === 'e2e.yml' ? 'push' : 'schedule',
    'github.ref': 'refs/heads/main',
    'github.workflow': name,
    'inputs.platform': 'all',
    ...Object.fromEntries(needs.map((need) => [`needs.${need}.result`, 'success'])),
    ...overrides,
  }
  return evaluate(job.if, context) ? evaluate(job.with.conclusion, context) : null
}

describe.each(alerts)('$file alert', ({ file, needs, job, jobs }) => {
  it('covers every job except the separate heartbeat and credentials check', () => {
    const omitted = Object.keys(jobs).filter((key) => jobs[key] !== job && !needs.includes(key))
    expect(omitted).toEqual(['heartbeat', 'app-check'].filter((key) => key in jobs))
  })

  it('reports a success when every job passed, and nothing when none ran', () => {
    expect(alert(file)).toBe('success')
    expect(alert(file, Object.fromEntries(needs.map((job) => [`needs.${job}.result`, 'skipped'])))).toBeNull()
  })

  it.each(needs)('reports a failure or a timeout of %s', (job) => {
    expect(alert(file, { [`needs.${job}.result`]: 'failure' })).toBe('failure')
    expect(alert(file, { [`needs.${job}.result`]: 'cancelled' })).toBe('failure')
  })

  it.each(needs)('stays quiet when the whole run was cancelled during %s', (job) => {
    expect(alert(file, { [`needs.${job}.result`]: 'cancelled', 'cancelled()': true })).toBeNull()
  })
})

it('reports a timeout even when dependent jobs were skipped', () => {
  expect(
    alert('release.yml', { 'needs.open_findings.result': 'cancelled', 'needs.version_bump.result': 'skipped' }),
  ).toBe('failure')
  expect(alert('qa-weekly.yml', { 'needs.build.result': 'cancelled', 'needs.explore.result': 'skipped' })).toBe(
    'failure',
  )
})

it('keeps partial runs and dry runs from closing incidents', () => {
  const dispatch = { 'github.event_name': 'workflow_dispatch' }
  expect(alert('release.yml', { ...dispatch, 'inputs.platform': 'ios' })).toBeNull()
  expect(
    alert('qa-weekly.yml', { ...dispatch, 'inputs.charters': 'desktop-shell', 'needs.explore.result': 'skipped' }),
  ).toBeNull()
  for (const file of ['qa-weekly.yml', 'ghcr-cleanup.yml']) {
    expect(alert(file, { ...dispatch, 'inputs.dry_run': true })).toBeNull()
  }
  expect(alert('qa-weekly.yml', { ...dispatch, 'inputs.dry_run': true, 'needs.build.result': 'cancelled' })).toBe(
    'failure',
  )
  expect(alert('qa-weekly.yml', { ...dispatch, 'inputs.fix_from_run': '123', 'needs.explore.result': 'skipped' })).toBe(
    'success',
  )
})
