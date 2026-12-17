/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { teamModel } from './org-model-fixtures'
import { matchesOrgModel } from './use-org-models-page-state'

describe('matchesOrgModel', () => {
  it('matches by name, model id or connection, ignoring case and spaces', () => {
    expect(matchesOrgModel(teamModel, '')).toBe(true)
    expect(matchesOrgModel(teamModel, ' team llama ')).toBe(true)
    expect(matchesOrgModel(teamModel, 'LLAMA-3')).toBe(true)
    expect(matchesOrgModel(teamModel, 'gateway')).toBe(true)
    expect(matchesOrgModel(teamModel, 'qwen')).toBe(false)
  })
})
