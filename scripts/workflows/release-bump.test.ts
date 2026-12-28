/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { evaluate, interpolate, loadWorkflow, type ExpressionContext } from './workflow-file'

type Workflow = {
  concurrency: { group: string }
  jobs: { [name: string]: { needs?: string | string[]; if?: string } }
}

const push = { 'github.event_name': 'push', 'github.ref': 'refs/heads/main', 'github.actor': 'someone' }
const bump = { ...push, 'github.actor': 'thunderbolt-release-bot[bot]' }
const pullRequest = {
  'github.event_name': 'pull_request',
  'github.event.pull_request.number': 7,
  'github.actor': 'someone',
}

// A release pushes its version bump to main just as it needs the runners, so main's checks skip that commit.
describe.each(['ci.yml', 'demo-videos.yml', 'e2e.yml', 'security.yml'])('%s', (file) => {
  const { concurrency, jobs } = loadWorkflow<Workflow>(file)

  /** The jobs that start by themselves; one with `needs` is skipped along with what it needs. */
  const started = (context: ExpressionContext) =>
    Object.entries(jobs)
      .filter(([, job]) => !job.needs && evaluate(job.if ?? 'true', context))
      .map(([name]) => name)
  const group = (context: ExpressionContext) => interpolate(concurrency.group, context)

  it('checks what people push and open, but not drafts', () => {
    expect(started(push)).not.toEqual([])
    expect(started(pullRequest)).not.toEqual([])
    expect(started({ ...pullRequest, 'github.event.pull_request.draft': true })).toEqual([])
  })

  it('skips the version bump of a release, except the job that uploads its source maps', () => {
    expect(started(bump)).toEqual(file === 'ci.yml' ? ['main-metrics'] : [])
  })

  it('does not let the bump cancel the checks of the commit before it', () => {
    expect(group(bump)).not.toBe(group(push))
    expect(group(push)).toBe(group({ ...push, 'github.actor': 'someone-else' }))
  })
})
