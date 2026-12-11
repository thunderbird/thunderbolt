/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

export const memoryMcpProviders = [
  {
    id: 'supermemory',
    name: 'Supermemory',
    url: 'https://mcp.supermemory.ai/mcp',
    documentationUrl: 'https://supermemory.ai/mcp/',
    scope: 'none',
  },
  {
    id: 'mem0',
    name: 'Mem0',
    url: 'https://mcp.mem0.ai/mcp/',
    documentationUrl: 'https://docs.mem0.ai/platform/mem0-mcp',
    scope: 'none',
  },
  {
    id: 'hindsight',
    name: 'Hindsight Cloud',
    url: 'https://api.hindsight.vectorize.io/mcp',
    documentationUrl: 'https://docs.hindsight.vectorize.io/cloud/mcp/',
    scope: 'bank',
  },
  {
    id: 'zep',
    name: 'Zep',
    url: 'https://api.getzep.com/mcp',
    documentationUrl: 'https://help.getzep.com/v4/context-mcp-server/connect',
    scope: 'none',
  },
  {
    id: 'solstone',
    name: 'solstone',
    hostSuffix: 'solstone.me',
    path: '/mcp',
    documentationUrl: 'https://solstone.app/integrate',
    scope: 'subdomain',
  },
] as const

export type MemoryMcpProvider = (typeof memoryMcpProviders)[number]
export type MemoryMcpProviderId = MemoryMcpProvider['id']

const bankIdPattern = /^[a-zA-Z0-9_-]+$/
const subdomainLabelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Extract a single valid DNS label directly before `hostSuffix`, or return null. */
const extractSubdomainLabel = (hostname: string, hostSuffix: string): string | null => {
  const suffix = `.${hostSuffix}`
  if (!hostname.endsWith(suffix)) {
    return null
  }
  const label = hostname.slice(0, -suffix.length)
  return subdomainLabelPattern.test(label) ? label : null
}

/**
 * Parse a user-entered subdomain ID, hostname, or HTTPS MCP URL for a
 * subdomain-scoped memory provider (such as `https://<id>.solstone.me/mcp`).
 * Returns the normalized lowercase single-label subdomain, or null when invalid.
 */
const parseProviderSubdomain = (value: string, hostSuffix: string, path: string): string | null => {
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('//')) {
    return null
  }
  const lower = trimmed.toLowerCase()
  if (subdomainLabelPattern.test(lower)) {
    return lower
  }
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`
  try {
    const url = new URL(candidate)
    if (
      url.protocol !== 'https:' ||
      url.port !== '' ||
      url.username !== '' ||
      url.password !== '' ||
      url.search !== '' ||
      url.hash !== ''
    ) {
      return null
    }
    if (url.pathname !== '' && url.pathname !== '/' && url.pathname !== path && url.pathname !== `${path}/`) {
      return null
    }
    return extractSubdomainLabel(url.hostname, hostSuffix)
  } catch {
    return null
  }
}

/** Avoid Mem0's POST redirect without changing the saved URL used for connection identity. */
export const memoryMcpTransportUrl = (value: string): string => {
  const url = new URL(value)
  if (url.origin !== 'https://mcp.mem0.ai' || url.pathname !== '/mcp') {
    return value
  }
  url.pathname = '/mcp/'
  return url.href
}

/** Gate dedicated memory-service origins even when an endpoint uses an encoded or alternate path. */
export const getMemoryMcpProvider = (value: string | null | undefined): MemoryMcpProvider | undefined => {
  if (!value) {
    return undefined
  }
  try {
    const url = new URL(value)
    return memoryMcpProviders.find((provider) => {
      if (provider.scope === 'subdomain') {
        return (
          url.protocol === 'https:' &&
          url.port === '' &&
          extractSubdomainLabel(url.hostname, provider.hostSuffix) !== null
        )
      }
      const endpoint = new URL(provider.url)
      return url.origin === endpoint.origin
    })
  } catch {
    return undefined
  }
}

/** Whether `scopeValue` is valid input for `provider` (always true for fixed-endpoint providers). */
export const isValidMemoryMcpScope = (provider: MemoryMcpProvider, scopeValue = ''): boolean => {
  if (provider.scope === 'none') {
    return true
  }
  if (provider.scope === 'bank') {
    return bankIdPattern.test(scopeValue.trim())
  }
  return parseProviderSubdomain(scopeValue, provider.hostSuffix, provider.path) !== null
}

/**
 * Build the canonical MCP server URL for `provider`.
 * Bank-scoped providers require an explicit bank ID; subdomain-scoped providers
 * require a valid single-label subdomain (or full HTTPS address under their domain).
 */
export const memoryMcpServerUrl = (provider: MemoryMcpProvider, scopeValue = ''): string => {
  if (provider.scope === 'none') {
    return provider.url
  }
  if (provider.scope === 'bank') {
    if (!bankIdPattern.test(scopeValue)) {
      throw new Error('Enter a memory bank ID using letters, numbers, hyphens, or underscores')
    }
    return `${provider.url}/${encodeURIComponent(scopeValue)}/`
  }
  const label = parseProviderSubdomain(scopeValue, provider.hostSuffix, provider.path)
  if (!label) {
    throw new Error(`Enter a valid ${provider.hostSuffix} address or full URL`)
  }
  return `https://${label}.${provider.hostSuffix}${provider.path}`
}
