/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { orgPolicyDefaults, resolveOrgPolicies, serializeOrgPolicy } from './org-policies'
import { powersyncTableNames } from './powersync-tables'

describe('org policies', () => {
  it('reads every policy as its default with no rows', () => {
    expect(resolveOrgPolicies([])).toEqual({
      personal_models_allowed: true,
      personal_agents_allowed: true,
      builtin_agent_allowed: true,
      default_model_id: null,
    })
    expect(resolveOrgPolicies([])).toEqual(orgPolicyDefaults)
  })

  it('applies a stored override', () => {
    expect(resolveOrgPolicies([{ key: 'personal_models_allowed', value: 'false' }])).toEqual({
      ...orgPolicyDefaults,
      personal_models_allowed: false,
    })
  })

  it('ignores unknown and unparsable rows', () => {
    expect(
      resolveOrgPolicies([
        { key: 'retired_policy', value: 'false' },
        { key: 'toString', value: 'false' },
        { key: 'personal_agents_allowed', value: 'nope' },
        { key: 'builtin_agent_allowed', value: 'FALSE' },
      ]),
    ).toEqual(orgPolicyDefaults)
  })

  it('round-trips a value through its stored text', () => {
    for (const value of [true, false]) {
      expect(
        resolveOrgPolicies([
          { key: 'builtin_agent_allowed', value: serializeOrgPolicy('builtin_agent_allowed', value) },
        ]).builtin_agent_allowed,
      ).toBe(value)
    }
  })

  it('round-trips a model id and a cleared pick', () => {
    for (const value of ['model-id', null]) {
      expect(
        resolveOrgPolicies([{ key: 'default_model_id', value: serializeOrgPolicy('default_model_id', value) }])
          .default_model_id,
      ).toBe(value)
    }
  })

  it('keeps every org table out of PowerSync', () => {
    expect(powersyncTableNames.filter((name) => name.startsWith('org_'))).toEqual([])
  })
})
