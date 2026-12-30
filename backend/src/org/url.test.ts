/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  isLocalDevelopmentUrl,
  isSameOrgUrl,
  isStoredOrgUrl,
  type OrgUrlScheme,
  orgUrlMaxLength,
  validateOrgUrl,
} from './url'

/** What `validateOrgUrl` threw, or null. */
const thrownBy = (raw: string, schemes?: OrgUrlScheme[]) => {
  try {
    validateOrgUrl(raw, { schemes })
    return null
  } catch (error) {
    return error as Error & { body?: { code?: string } }
  }
}

const codeOf = (raw: string, schemes?: OrgUrlScheme[]) => thrownBy(raw, schemes)?.body?.code ?? null

const nodeEnv = process.env.NODE_ENV

afterEach(() => {
  process.env.NODE_ENV = nodeEnv
})

describe('validateOrgUrl', () => {
  it('stores the parsed URL: host lowercased, default port dropped, path and trailing slash kept', () => {
    expect(validateOrgUrl(' https://MCP.example.com:443/mcp/ ')).toBe('https://mcp.example.com/mcp/')
    expect(validateOrgUrl('https://llm.example.com/v1')).toBe('https://llm.example.com/v1')
    expect(validateOrgUrl('https://llm.example.com')).toBe('https://llm.example.com/')
  })

  it('refuses plain http unless the caller allows it, which a dialer then limits to private networks', () => {
    expect(codeOf('http://llm.example.com/v1')).toBe('ORG_URL_INVALID')
    expect(validateOrgUrl('http://llm.internal:8080/v1', { allowPlainHttp: true })).toBe('http://llm.internal:8080/v1')
    expect(validateOrgUrl('http://192.168.1.10:8080', { allowPlainHttp: true })).toBe('http://192.168.1.10:8080/')
  })

  it('refuses credentials, a query, a fragment (bare ones too), another scheme or no URL', () => {
    for (const raw of [
      'https://user:pass@llm.example.com',
      'https://llm.example.com/v1?key=x',
      'https://llm.example.com/v1#x',
      'https://llm.example.com/v1?',
      'https://llm.example.com/v1#',
      'ftp://llm.example.com',
      'not a url',
    ]) {
      expect(codeOf(raw)).toBe('ORG_URL_INVALID')
    }
  })

  it('refuses a URL over the length limit', () => {
    expect(codeOf(`https://llm.example.com/${'a'.repeat(orgUrlMaxLength)}`)).toBe('ORG_URL_INVALID')
    expect(codeOf(`https://llm.example.com/${'a'.repeat(orgUrlMaxLength - 30)}`)).toBeNull()
  })

  it('never quotes the URL in its message', () => {
    const error = thrownBy('https://user:sk-test-secret@llm.example.com')
    expect(error).not.toBeNull()
    expect(JSON.stringify(error)).not.toContain('sk-test-secret')
    expect(error?.message).not.toContain('sk-test-secret')
  })

  it('accepts ws and wss only when asked', () => {
    expect(codeOf('wss://agent.example.com')).toBe('ORG_URL_INVALID')
    expect(validateOrgUrl('wss://agent.example.com/acp', { schemes: ['wss'] })).toBe('wss://agent.example.com/acp')
    expect(codeOf('https://agent.example.com', ['wss'])).toBe('ORG_URL_INVALID')
    expect(codeOf('ws://agent.example.com', ['wss'])).toBe('ORG_URL_INVALID')
  })

  it('accepts plain loopback in tests and development only', () => {
    expect(validateOrgUrl('http://localhost:9878/v1')).toBe('http://localhost:9878/v1')
    expect(validateOrgUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1')
    expect(validateOrgUrl('ws://localhost:9000', { schemes: ['wss'] })).toBe('ws://localhost:9000/')
    expect(codeOf('ws://localhost:9000')).toBe('ORG_URL_INVALID')
    process.env.NODE_ENV = 'development'
    expect(validateOrgUrl('http://[::1]:9878')).toBe('http://[::1]:9878/')
    process.env.NODE_ENV = 'production'
    expect(codeOf('http://localhost:9878/v1')).toBe('ORG_URL_INVALID')
    expect(codeOf('ws://localhost:9000', ['wss'])).toBe('ORG_URL_INVALID')
  })
})

describe('isSameOrgUrl', () => {
  it('matches spellings of one endpoint, and nothing that fails the rules', () => {
    expect(isSameOrgUrl('https://mcp.example.com/mcp/', 'https://MCP.example.com/mcp')).toBe(true)
    expect(isSameOrgUrl(' https://LLM.example.com:443/v1/ ', 'https://llm.example.com/v1')).toBe(true)
    expect(isSameOrgUrl('https://llm.example.com', 'https://llm.example.com/')).toBe(true)
    expect(isSameOrgUrl('https://mcp.example.com/mcp', 'https://mcp.example.com/other')).toBe(false)
    expect(isSameOrgUrl('https://mcp.example.com/mcp', 'https://mcp.example.com/mcp?x=1')).toBe(false)
    expect(isSameOrgUrl('https://mcp.example.com/mcp', 'not a url')).toBe(false)
  })
})

describe('isLocalDevelopmentUrl', () => {
  it('is true only for plain loopback outside production', () => {
    expect(isLocalDevelopmentUrl('http://localhost:9878')).toBe(true)
    expect(isLocalDevelopmentUrl('ws://127.0.0.1:9000')).toBe(true)
    expect(isLocalDevelopmentUrl('https://localhost:9878')).toBe(false)
    expect(isLocalDevelopmentUrl('http://llm.example.com')).toBe(false)
    process.env.NODE_ENV = 'production'
    expect(isLocalDevelopmentUrl('http://localhost:9878')).toBe(false)
  })
})

describe('isStoredOrgUrl', () => {
  it('matches the stored string by its exact parse, a plain-http one included', () => {
    expect(isStoredOrgUrl('http://llm.internal:8080', 'http://llm.internal:8080/')).toBe(true)
    expect(isStoredOrgUrl(' http://llm.internal:8080/ ', 'http://llm.internal:8080/')).toBe(true)
    expect(isStoredOrgUrl('http://llm.internal:9090/', 'http://llm.internal:8080/')).toBe(false)
  })

  it('falls back to isSameOrgUrl for secure URLs, trailing slashes aside', () => {
    expect(isStoredOrgUrl('https://api.example.com/v1/', 'https://api.example.com/v1')).toBe(true)
    expect(isStoredOrgUrl('https://other.example.com/v1', 'https://api.example.com/v1')).toBe(false)
    expect(isStoredOrgUrl('not a url', 'https://api.example.com/v1')).toBe(false)
  })
})
