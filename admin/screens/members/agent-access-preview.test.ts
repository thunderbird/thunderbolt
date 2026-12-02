/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import type { GroupOrgAgentGrant, MemberOrgAgentAccess, OrgDeploymentAgent } from '@shared/org-agents'
import { deploymentAgentAccess, previewAgentAccess } from './agent-access-preview'

const ops = { id: 'g1', name: 'Ops' }
const design = { id: 'g2', name: 'Design' }

const pipeline: MemberOrgAgentAccess = {
  agent: { id: 'p1', name: 'Pipeline', origin: 'deployment' },
  sources: [{ kind: 'everyone' }],
}
const reviewer: MemberOrgAgentAccess = {
  agent: { id: 'a1', name: 'Reviewer', origin: 'admin' },
  sources: [
    { kind: 'local_group', groupId: 'g1', name: 'Ops' },
    { kind: 'scim_group', connectionId: 'c1', scimGroupId: 's1', displayName: 'Engineering' },
  ],
}
const grant = (id: string, name: string): GroupOrgAgentGrant => ({ grantId: `grant-${id}`, agent: { id, name } })

describe('previewAgentAccess', () => {
  it('is the base for the groups the base already reflects', () => {
    const base = [pipeline, reviewer]

    expect(previewAgentAccess(base, [ops], new Map([['g1', [grant('a1', 'Reviewer')]]]))).toEqual(base)
  })

  it('adds the agents a joined group is granted, with that group as their source', () => {
    const preview = previewAgentAccess(
      [pipeline, reviewer],
      [ops, design],
      new Map([['g2', [grant('a1', 'Reviewer'), grant('a2', 'Designer')]]]),
    )

    expect(preview).toEqual([
      pipeline,
      { ...reviewer, sources: [...reviewer.sources, { kind: 'local_group', groupId: 'g2', name: 'Design' }] },
      {
        agent: { id: 'a2', name: 'Designer', origin: 'admin' },
        sources: [{ kind: 'local_group', groupId: 'g2', name: 'Design' }],
      },
    ])
  })

  it('drops a left local group from the sources, and an agent with no source left', () => {
    const onlyOps: MemberOrgAgentAccess = {
      agent: { id: 'a3', name: 'Ops bot', origin: 'admin' },
      sources: [{ kind: 'local_group', groupId: 'g1', name: 'Ops' }],
    }

    expect(previewAgentAccess([pipeline, reviewer, onlyOps], [], new Map())).toEqual([
      pipeline,
      { ...reviewer, sources: [reviewer.sources[1]] },
    ])
  })

  it('adds nothing for a group whose grants have not loaded', () => {
    expect(previewAgentAccess([pipeline], [design], new Map())).toEqual([pipeline])
  })
})

describe('deploymentAgentAccess', () => {
  const agent = (id: string, enabled: boolean, allowedByEnv: boolean): OrgDeploymentAgent => ({
    id,
    name: id,
    description: null,
    enabled,
    allowedByEnv,
  })

  it('opens to everyone each deployment agent that is on and allowed by the deployment', () => {
    expect(
      deploymentAgentAccess([agent('on', true, true), agent('off', false, true), agent('env', true, false)]),
    ).toEqual([{ agent: { id: 'on', name: 'on', origin: 'deployment' }, sources: [{ kind: 'everyone' }] }])
  })
})
