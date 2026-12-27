/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { describe, expect, it } from 'bun:test'
import { defaultOtariOrigin, getOtariEndpoints } from '@/lib/otari-auth'
import { providerDefinitions } from './registry'

describe('providerDefinitions', () => {
  it("lists the member's providers in the picker's order", () => {
    expect(providerDefinitions).toEqual([
      { id: 'tinfoil', name: 'Tinfoil', capabilities: ['models', 'search'], oauth: true, requiresUrl: false },
      {
        id: 'otari',
        name: 'Otari',
        capabilities: ['models', 'search'],
        oauth: true,
        requiresUrl: true,
        defaultUrl: getOtariEndpoints(defaultOtariOrigin).inference,
      },
      { id: 'openrouter', name: 'OpenRouter', capabilities: ['models'], oauth: true, requiresUrl: false },
      { id: 'trustedrouter', name: 'TrustedRouter', capabilities: ['models'], oauth: false, requiresUrl: false },
      { id: 'openai', name: 'OpenAI', capabilities: ['models'], oauth: true, requiresUrl: false },
      { id: 'anthropic', name: 'Anthropic', capabilities: ['models'], oauth: false, requiresUrl: false },
      { id: 'custom', name: 'OpenAI-compatible', capabilities: ['models'], oauth: false, requiresUrl: true },
      { id: 'exa', name: 'Exa', capabilities: ['search'], oauth: true, requiresUrl: false },
      { id: 'brave', name: 'Brave', capabilities: ['search'], oauth: false, requiresUrl: false },
      { id: 'tavily', name: 'Tavily', capabilities: ['search'], oauth: true, requiresUrl: false },
    ])
  })
})
