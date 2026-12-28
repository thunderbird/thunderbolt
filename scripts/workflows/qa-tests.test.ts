/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, it } from 'bun:test'
import { evaluate, loadWorkflow } from './workflow-file'

it('runs the QA suite once on a pull request and in five parallel jobs on main', () => {
  const { jobs } = loadWorkflow<{ jobs: { 'qa-tests': { strategy: { matrix: { run: string } } } } }>('ci.yml')
  const { run } = jobs['qa-tests'].strategy.matrix
  expect(evaluate(run, { 'github.event_name': 'pull_request' })).toEqual([1])
  expect(evaluate(run, { 'github.event_name': 'push' })).toEqual([1, 2, 3, 4, 5])
})
