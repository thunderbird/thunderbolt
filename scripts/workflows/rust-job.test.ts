/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, it } from 'bun:test'
import { evaluate, loadWorkflow } from './workflow-file'

type Step = { name?: string; if?: string; run?: string }

const { jobs } = loadWorkflow<{ jobs: { rust: { steps: Step[] } } }>('ci.yml')

const stepNamed = (name: string) => {
  const step = jobs.rust.steps.find((candidate) => candidate.name === name)
  if (!step) {
    throw new Error(`The rust job has no step named "${name}"`)
  }
  return step
}

it('checks the ACP client crate only when it or the workflow changed', () => {
  const condition = stepNamed('Build and check ACP client crate').if ?? ''
  expect(evaluate(condition, { 'needs.detect-changes.outputs.acp-crate': 'true' })).toBe(true)
  expect(evaluate(condition, { 'needs.detect-changes.outputs.acp-crate': 'false' })).toBe(false)
})
