/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { i18n } from '@lingui/core'
import { describe, expect, it } from 'bun:test'

import type { Agent } from '@/types/acp'
import { acpEndpointLabel, agentProvenanceLine } from './agent-provenance'

const customAgent = (overrides: Partial<Agent> = {}): Agent => ({
  id: 'agent-1',
  name: 'My Agent',
  type: 'remote-acp',
  transport: 'websocket',
  url: 'wss://example.com/ws',
  description: null,
  icon: null,
  enabled: 1,
  isSystem: 0,
  userId: 'user-1',
  deletedAt: null,
  ...overrides,
})

describe('acpEndpointLabel', () => {
  it('returns the endpoint host for WebSocket agents', () => {
    expect(acpEndpointLabel(i18n, { transport: 'websocket', url: 'wss://example.com:8080/ws' })).toBe(
      'example.com:8080',
    )
  })

  it('returns a generic peer label for iroh targets', () => {
    expect(acpEndpointLabel(i18n, { transport: 'iroh', url: 'a'.repeat(52) })).toBe('iroh peer')
  })

  it('returns empty for a missing url', () => {
    expect(acpEndpointLabel(i18n, { transport: 'websocket', url: null })).toBe('')
  })

  it('falls back to the raw string when the url does not parse', () => {
    expect(acpEndpointLabel(i18n, { transport: 'websocket', url: 'not a url' })).toBe('not a url')
  })
})

describe('agentProvenanceLine', () => {
  it('labels the built-in agent', () => {
    expect(agentProvenanceLine(i18n, customAgent({ type: 'built-in' }))).toBe('Your agent · built into the app')
  })

  it('labels system agents', () => {
    expect(agentProvenanceLine(i18n, customAgent({ isSystem: 1 }))).toBe('System agent · always available')
  })

  it('labels custom agents with their endpoint host', () => {
    expect(agentProvenanceLine(i18n, customAgent())).toBe('Connected agent · example.com')
  })
})

describe('agentProvenanceLine for an org agent', () => {
  it('names the organization and the host', () => {
    expect(
      agentProvenanceLine(i18n, customAgent({ isSystem: 1, orgCategory: 'sealed', url: 'wss://agent.corp.test/acp' })),
    ).toBe('Organization agent · agent.corp.test')
  })

  it('names the deployment for a pipeline the deployment serves', () => {
    expect(
      agentProvenanceLine(
        i18n,
        customAgent({
          isSystem: 1,
          orgCategory: 'sealed',
          orgOrigin: 'deployment',
          type: 'managed-acp',
          url: 'wss://tb.corp.test/v1/haystack/ws',
        }),
      ),
    ).toBe('Deployment agent · tb.corp.test')
  })

  it('names the deployment for a deployment agent on a URL of its own, by its origin', () => {
    const agent = customAgent({
      isSystem: 1,
      orgCategory: 'sealed',
      orgOrigin: 'deployment',
      url: 'wss://rag.corp.test/acp',
    })
    expect(agentProvenanceLine(i18n, agent)).toBe('Deployment agent · rag.corp.test')
    expect(agentProvenanceLine(i18n, { ...agent, orgOrigin: 'admin' })).toBe('Organization agent · rag.corp.test')
  })
})
