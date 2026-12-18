/* UNLICENSED — license TBD. This file is not licensed under MPL-2.0.
 * All rights reserved. See admin/LICENSE.
 * Enterprise support and licensing: contact info@thunderbolt.io. */

import { describe, expect, it } from 'bun:test'
import { getOrgProviderDefinition, orgProviderDefinitions } from './org-provider-definitions'

describe('orgProviderDefinitions', () => {
  it("lists the creatable providers in the admin picker's order", () => {
    expect(orgProviderDefinitions).toEqual([
      {
        id: 'openai',
        name: 'OpenAI',
        capabilities: ['models'],
        oauth: false,
        requiresUrl: false,
        defaultUrl: 'https://api.openai.com/v1',
      },
      {
        id: 'anthropic',
        name: 'Anthropic',
        capabilities: ['models'],
        oauth: false,
        requiresUrl: false,
        defaultUrl: 'https://api.anthropic.com',
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        capabilities: ['models'],
        oauth: false,
        requiresUrl: false,
        defaultUrl: 'https://openrouter.ai/api/v1',
      },
      {
        id: 'fireworks',
        name: 'Fireworks',
        capabilities: ['models'],
        oauth: false,
        requiresUrl: false,
        defaultUrl: 'https://api.fireworks.ai/inference/v1',
      },
      {
        id: 'custom',
        name: 'OpenAI-compatible',
        capabilities: ['models'],
        oauth: false,
        requiresUrl: true,
      },
      {
        id: 'haystack',
        name: 'Haystack',
        capabilities: [],
        oauth: false,
        requiresUrl: true,
      },
    ])
  })
})

describe('getOrgProviderDefinition', () => {
  it.each([
    ['tinfoil', 'Tinfoil'],
    ['exa', 'Exa'],
  ] as const)('names the deployment-only provider %s without a sign-in or URL', (id, name) => {
    const definition = getOrgProviderDefinition(id)
    expect(definition).toMatchObject({ id, name, oauth: false, requiresUrl: false })
    expect(definition.defaultUrl).toBeUndefined()
  })
})
