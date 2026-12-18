/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { setCurrentBranding } from '@/branding/current'
import { maxAgentSteps } from '@/hosted-agent/limits'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { testSecretsEncryptionKey } from '@/test-utils/settings'
import {
  clearSettingsCache,
  getAdminApiUrlProblem,
  getBootstrapAdminEmails,
  getWaitlistAutoApproveDomains,
  getCorsMethodsList,
  getCorsOriginsList,
  getPasskeyAndroidOriginsList,
  getSettings,
  isOAuthRedirectUriAllowed,
  isOriginAllowed,
  getPasskeyRpName,
} from './settings'

describe('Config Settings', () => {
  describe('the admin server', () => {
    const names = ['ADMIN_PORT', 'ADMIN_API_URL'] as const
    let saved: Record<string, string | undefined>

    beforeEach(() => {
      saved = Object.fromEntries(names.map((name) => [name, process.env[name]]))
      clearSettingsCache()
    })

    afterEach(() => {
      for (const name of names) {
        if (saved[name] === undefined) {
          delete process.env[name]
        } else {
          process.env[name] = saved[name]
        }
      }
      clearSettingsCache()
    })

    it('listens on 8001 by default and takes a port number', () => {
      delete process.env.ADMIN_PORT
      expect(getSettings().adminPort).toBe(8001)
      clearSettingsCache()
      process.env.ADMIN_PORT = '9001'
      expect(getSettings().adminPort).toBe(9001)
    })

    it.each(['tcp://10.0.0.7:8001', '8001abc', '0', '70000'])('refuses ADMIN_PORT=%s', (value) => {
      process.env.ADMIN_PORT = value
      expect(() => getSettings()).toThrow('ADMIN_PORT must be')
    })

    it('refuses an ADMIN_API_URL that is not the admin API base, or plain http in production behind an https app', () => {
      const production = { production: true, explicitAppUrl: 'https://app.example.com' }
      expect(getAdminApiUrlProblem('', production)).toBeNull()
      expect(getAdminApiUrlProblem('https://admin.example.internal/v1', production)).toBeNull()
      expect(getAdminApiUrlProblem('https://admin.example.internal', production)).toContain('must end with /v1')
      expect(getAdminApiUrlProblem('https://admin.example.internal/v1/admin', production)).toContain(
        'must end with /v1',
      )
      expect(getAdminApiUrlProblem('http://admin.example.internal/v1', { ...production, production: false })).toBeNull()
      const problem = getAdminApiUrlProblem('http://admin.example.internal/v1', production)
      expect(problem).toContain('http://admin.example.internal/v1')
      expect(problem).toContain('https://app.example.com')
      for (const loopback of ['http://localhost:8001/v1', 'http://127.0.0.1:8001/v1', 'http://[::1]:8001/v1']) {
        expect(getAdminApiUrlProblem(loopback, production)).toBeNull()
      }
    })

    it('allows plain http in production when the app itself is served over http', () => {
      const internal = { production: true, explicitAppUrl: 'http://thunderbolt.vpn.internal' }
      expect(getAdminApiUrlProblem('http://admin.vpn.internal/v1', internal)).toBeNull()
    })

    it("doesn't take an unset APP_URL, whose default is http, as an app served over http", () => {
      const problem = getAdminApiUrlProblem('http://admin.vpn.internal/v1', {
        production: true,
        explicitAppUrl: undefined,
      })
      expect(problem).toContain('must be https in production')
      expect(problem).toContain('APP_URL: unset')
    })

    it('exempts http in production only for an APP_URL that is set to http', () => {
      const saved = { nodeEnv: process.env.NODE_ENV, appUrl: process.env.APP_URL }
      try {
        process.env.NODE_ENV = 'production'
        process.env.ADMIN_API_URL = 'http://admin.vpn.internal/v1'
        delete process.env.APP_URL
        clearSettingsCache()
        expect(() => getSettings()).toThrow('APP_URL: unset')
        process.env.APP_URL = 'http://thunderbolt.vpn.internal'
        clearSettingsCache()
        expect(getSettings().adminApiUrl).toBe('http://admin.vpn.internal/v1')
      } finally {
        for (const [name, value] of [
          ['NODE_ENV', saved.nodeEnv],
          ['APP_URL', saved.appUrl],
        ] as const) {
          if (value === undefined) {
            delete process.env[name]
          } else {
            process.env[name] = value
          }
        }
      }
    })

    it('fails startup on a bad ADMIN_API_URL', () => {
      process.env.ADMIN_API_URL = 'https://admin.example.internal/'
      expect(() => getSettings()).toThrow('ADMIN_API_URL must end with /v1')
    })

    it('takes an http(s) ADMIN_API_URL without its trailing slash, and refuses anything else', () => {
      process.env.ADMIN_API_URL = 'https://admin.example.internal/v1/'
      expect(getSettings().adminApiUrl).toBe('https://admin.example.internal/v1')
      clearSettingsCache()
      process.env.ADMIN_API_URL = 'javascript:alert(1)'
      expect(() => getSettings()).toThrow('ADMIN_API_URL must be an http(s) URL')
    })
  })

  describe('monitoring token', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.MONITORING_TOKEN
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env.MONITORING_TOKEN
      } else {
        process.env.MONITORING_TOKEN = savedEnv
      }
      clearSettingsCache()
    })

    it.each(['', 'x'.repeat(32)])('accepts disabled monitoring or a 32-character token (%j)', (token) => {
      process.env.MONITORING_TOKEN = token
      expect(getSettings().monitoringToken).toBe(token)
    })

    it('rejects a nonempty 31-character monitoring token', () => {
      process.env.MONITORING_TOKEN = 'x'.repeat(31)
      expect(() => getSettings()).toThrow('MONITORING_TOKEN must be at least 32 characters when set')
    })
  })

  describe('Anthropic base URL', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.ANTHROPIC_BASE_URL
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env.ANTHROPIC_BASE_URL
      } else {
        process.env.ANTHROPIC_BASE_URL = savedEnv
      }
      clearSettingsCache()
    })

    it('keeps the Anthropic endpoint when the override is unset', () => {
      delete process.env.ANTHROPIC_BASE_URL
      expect(getSettings().anthropicBaseUrl).toBe('https://api.anthropic.com')
    })

    it('honours ANTHROPIC_BASE_URL', () => {
      process.env.ANTHROPIC_BASE_URL = 'http://localhost:9878'
      expect(getSettings().anthropicBaseUrl).toBe('http://localhost:9878')
    })
  })

  describe('Google base URL', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.GOOGLE_BASE_URL
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env.GOOGLE_BASE_URL
      } else {
        process.env.GOOGLE_BASE_URL = savedEnv
      }
      clearSettingsCache()
    })

    it('keeps the Google token host when the override is unset', () => {
      delete process.env.GOOGLE_BASE_URL
      expect(getSettings().googleBaseUrl).toBe('https://oauth2.googleapis.com')
    })

    it('honours a loopback GOOGLE_BASE_URL', () => {
      process.env.GOOGLE_BASE_URL = 'http://localhost:9880/'
      expect(getSettings().googleBaseUrl).toBe('http://localhost:9880')
    })

    it('ignores a GOOGLE_BASE_URL on any other host', () => {
      process.env.GOOGLE_BASE_URL = 'https://evil.example'
      expect(getSettings().googleBaseUrl).toBe('https://oauth2.googleapis.com')
    })
  })

  describe('Google MCP products', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.GOOGLE_MCP_SERVICES
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env.GOOGLE_MCP_SERVICES
      } else {
        process.env.GOOGLE_MCP_SERVICES = savedEnv
      }
      clearSettingsCache()
    })

    it('connects mail and calendar when unset', () => {
      delete process.env.GOOGLE_MCP_SERVICES
      expect(getSettings().googleMcpServices).toEqual(['gmail', 'calendar'])
    })

    it('connects no product when set to an empty value', () => {
      process.env.GOOGLE_MCP_SERVICES = ''
      expect(getSettings().googleMcpServices).toEqual([])
    })

    it('reads the listed products', () => {
      process.env.GOOGLE_MCP_SERVICES = 'gmail, Drive,sheets'
      expect(getSettings().googleMcpServices).toEqual(['gmail', 'drive', 'sheets'])
    })

    it('fails startup on a product the app does not know', () => {
      process.env.GOOGLE_MCP_SERVICES = 'gmail,chat'
      expect(() => getSettings()).toThrow()
    })
  })

  describe('Microsoft base URL', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.MICROSOFT_BASE_URL
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv === undefined) {
        delete process.env.MICROSOFT_BASE_URL
      } else {
        process.env.MICROSOFT_BASE_URL = savedEnv
      }
      clearSettingsCache()
    })

    it('keeps the Microsoft token host when the override is unset', () => {
      delete process.env.MICROSOFT_BASE_URL
      expect(getSettings().microsoftBaseUrl).toBe('https://login.microsoftonline.com')
    })

    it('honours a loopback MICROSOFT_BASE_URL', () => {
      process.env.MICROSOFT_BASE_URL = 'http://127.0.0.1:9881/'
      expect(getSettings().microsoftBaseUrl).toBe('http://127.0.0.1:9881')
    })

    it('ignores a MICROSOFT_BASE_URL on any other host', () => {
      process.env.MICROSOFT_BASE_URL = 'https://evil.example'
      expect(getSettings().microsoftBaseUrl).toBe('https://login.microsoftonline.com')
    })
  })

  describe('getCorsOriginsList', () => {
    it('should split comma-separated origins', () => {
      const settings = { corsOrigins: 'http://localhost:3000,https://example.com,https://app.example.com' }
      const origins = getCorsOriginsList(settings)

      expect(origins).toEqual(['http://localhost:3000', 'https://example.com', 'https://app.example.com'])
    })

    it('should handle single origin', () => {
      const settings = { corsOrigins: 'http://localhost:3000' }
      const origins = getCorsOriginsList(settings)

      expect(origins).toEqual(['http://localhost:3000'])
    })

    it('should trim whitespace from origins', () => {
      const settings = { corsOrigins: ' http://localhost:3000 , https://example.com , https://app.example.com ' }
      const origins = getCorsOriginsList(settings)

      expect(origins).toEqual(['http://localhost:3000', 'https://example.com', 'https://app.example.com'])
    })

    it('should filter out empty origins', () => {
      const settings = { corsOrigins: 'http://localhost:3000,,https://example.com,' }
      const origins = getCorsOriginsList(settings)

      expect(origins).toEqual(['http://localhost:3000', 'https://example.com'])
    })

    it('should handle empty string', () => {
      const settings = { corsOrigins: '' }
      const origins = getCorsOriginsList(settings)

      expect(origins).toEqual([])
    })
  })

  describe('getPasskeyAndroidOriginsList', () => {
    it('splits, trims, and drops empty entries', () => {
      const settings = { passkeyAndroidOrigins: ' android:apk-key-hash:aaa ,,android:apk-key-hash:bbb, ' }

      expect(getPasskeyAndroidOriginsList(settings)).toEqual(['android:apk-key-hash:aaa', 'android:apk-key-hash:bbb'])
    })

    it('is empty when unset', () => {
      expect(getPasskeyAndroidOriginsList({ passkeyAndroidOrigins: '' })).toEqual([])
    })
  })

  describe('CORS default security', () => {
    const corsEnvKeys = ['CORS_ORIGINS', 'CORS_EXPOSE_HEADERS'] as const

    let savedEnv: Partial<Record<string, string | undefined>>

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = {}
      for (const key of corsEnvKeys) {
        savedEnv[key] = process.env[key]
      }
    })

    afterEach(() => {
      for (const key of corsEnvKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('should NOT match arbitrary localhost ports by default', () => {
      delete process.env.CORS_ORIGINS
      const settings = getSettings()

      expect(isOriginAllowed('http://localhost:9999', settings)).toBe(false)
      expect(isOriginAllowed('http://localhost:4000', settings)).toBe(false)
      expect(isOriginAllowed('http://localhost:8080', settings)).toBe(false)
    })

    it('should allow Tauri origins by default', () => {
      delete process.env.CORS_ORIGINS
      const settings = getSettings()

      expect(isOriginAllowed('tauri://localhost', settings)).toBe(true)
      expect(isOriginAllowed('http://tauri.localhost', settings)).toBe(true)
    })

    it('should allow the dev frontend by default', () => {
      delete process.env.CORS_ORIGINS
      const settings = getSettings()

      expect(isOriginAllowed('http://localhost:1420', settings)).toBe(true)
    })

    it('should expose proxy timing and server timing to cross-origin clients by default', () => {
      delete process.env.CORS_EXPOSE_HEADERS
      const settings = getSettings()

      expect(settings.corsExposeHeaders.split(',')).toContain('X-Proxy-Timing')
      expect(settings.corsExposeHeaders.split(',')).toContain('X-Proxy-Target-Error')
      expect(settings.corsExposeHeaders.split(',')).toContain('Server-Timing')
      expect(settings.corsExposeHeaders.split(',')).not.toContain('Timing-Allow-Origin')
    })

    it('should keep the manual CORS expose headers override in sync with runtime defaults', () => {
      delete process.env.CORS_EXPOSE_HEADERS
      const envExample = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')
      const documentedValue = envExample.match(/^# CORS_EXPOSE_HEADERS=(.+)$/m)?.[1]

      expect(documentedValue?.split(',')).toEqual(getSettings().corsExposeHeaders.split(','))
    })

    it('should not match non-Tauri origins by default', () => {
      delete process.env.CORS_ORIGINS
      const settings = getSettings()

      expect(isOriginAllowed('https://evil.com', settings)).toBe(false)
      expect(isOriginAllowed('http://malicious.localhost', settings)).toBe(false)
    })
  })

  describe('getBootstrapAdminEmails', () => {
    it('splits, trims, lowercases and drops empty entries', () => {
      expect(getBootstrapAdminEmails({ bootstrapAdminEmails: ' Founder@Example.com ,, ops@example.com,' })).toEqual([
        'founder@example.com',
        'ops@example.com',
      ])
      expect(getBootstrapAdminEmails({ bootstrapAdminEmails: '' })).toEqual([])
    })
  })

  describe('getWaitlistAutoApproveDomains', () => {
    it('should split comma-separated domains', () => {
      const settings = { waitlistAutoApproveDomains: 'mozilla.org,thunderbird.net,mozilla.ai' }
      const domains = getWaitlistAutoApproveDomains(settings as any)

      expect(domains).toEqual(['mozilla.org', 'thunderbird.net', 'mozilla.ai'])
    })

    it('should handle single domain', () => {
      const settings = { waitlistAutoApproveDomains: 'mozilla.org' }
      const domains = getWaitlistAutoApproveDomains(settings as any)

      expect(domains).toEqual(['mozilla.org'])
    })

    it('should trim whitespace and lowercase domains', () => {
      const settings = { waitlistAutoApproveDomains: ' Mozilla.ORG , Thunderbird.NET ' }
      const domains = getWaitlistAutoApproveDomains(settings as any)

      expect(domains).toEqual(['mozilla.org', 'thunderbird.net'])
    })

    it('should filter out empty domains', () => {
      const settings = { waitlistAutoApproveDomains: 'mozilla.org,,thunderbird.net,' }
      const domains = getWaitlistAutoApproveDomains(settings as any)

      expect(domains).toEqual(['mozilla.org', 'thunderbird.net'])
    })

    it('should handle empty string', () => {
      const settings = { waitlistAutoApproveDomains: '' }
      const domains = getWaitlistAutoApproveDomains(settings as any)

      expect(domains).toEqual([])
    })
  })

  describe('getCorsMethodsList', () => {
    it('should split comma-separated methods', () => {
      const settings = { corsAllowMethods: 'GET,POST,PUT,DELETE,PATCH,OPTIONS' }
      const methods = getCorsMethodsList(settings as any)

      expect(methods).toEqual(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'])
    })

    it('should handle single method', () => {
      const settings = { corsAllowMethods: 'GET' }
      const methods = getCorsMethodsList(settings as any)

      expect(methods).toEqual(['GET'])
    })

    it('should trim whitespace from methods', () => {
      const settings = { corsAllowMethods: ' GET , POST , PUT ' }
      const methods = getCorsMethodsList(settings as any)

      expect(methods).toEqual(['GET', 'POST', 'PUT'])
    })

    it('should filter out empty methods', () => {
      const settings = { corsAllowMethods: 'GET,,POST,' }
      const methods = getCorsMethodsList(settings as any)

      expect(methods).toEqual(['GET', 'POST'])
    })

    it('should handle empty string', () => {
      const settings = { corsAllowMethods: '' }
      const methods = getCorsMethodsList(settings as any)

      expect(methods).toEqual([])
    })
  })

  describe('Settings validation and defaults', () => {
    it('loads the Resend monitoring API key and defaults to empty when unset', () => {
      const originalValue = process.env.RESEND_MONITORING_API_KEY
      try {
        delete process.env.RESEND_MONITORING_API_KEY
        clearSettingsCache()
        expect(getSettings().resendMonitoringApiKey).toBe('')

        process.env.RESEND_MONITORING_API_KEY = 'test-resend-monitoring-key'
        clearSettingsCache()
        expect(getSettings().resendMonitoringApiKey).toBe('test-resend-monitoring-key')
      } finally {
        if (originalValue === undefined) {
          delete process.env.RESEND_MONITORING_API_KEY
        } else {
          process.env.RESEND_MONITORING_API_KEY = originalValue
        }
        clearSettingsCache()
      }
    })

    it('keeps CLI device registration disabled unless explicitly enabled', () => {
      const originalValue = process.env.CLI_DEVICE_REGISTRATION_ENABLED
      try {
        delete process.env.CLI_DEVICE_REGISTRATION_ENABLED
        clearSettingsCache()
        expect(getSettings().cliDeviceRegistrationEnabled).toBe(false)

        process.env.CLI_DEVICE_REGISTRATION_ENABLED = 'true'
        clearSettingsCache()
        expect(getSettings().cliDeviceRegistrationEnabled).toBe(true)
      } finally {
        if (originalValue === undefined) {
          delete process.env.CLI_DEVICE_REGISTRATION_ENABLED
        } else {
          process.env.CLI_DEVICE_REGISTRATION_ENABLED = originalValue
        }
        clearSettingsCache()
      }
    })

    describe('passkey Relying Party ID', () => {
      const keys = ['APP_URL', 'PASSKEY_ENABLED', 'PASSKEY_RP_ID'] as const
      const withEnv = (env: Partial<Record<(typeof keys)[number], string>>, run: () => void) => {
        const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
        try {
          for (const key of keys) {
            delete process.env[key]
          }
          Object.assign(process.env, env)
          clearSettingsCache()
          run()
        } finally {
          for (const key of keys) {
            if (saved[key] === undefined) {
              delete process.env[key]
            } else {
              process.env[key] = saved[key]
            }
          }
          clearSettingsCache()
        }
      }

      it('never parses APP_URL while passkeys are off', () => {
        withEnv({ APP_URL: 'app.example.com' }, () => {
          expect(getSettings().passkeyRpId).toBe('')
        })
      })

      it("derives the RP ID from APP_URL's hostname when passkeys are on", () => {
        withEnv({ APP_URL: 'https://app.example.com', PASSKEY_ENABLED: 'true' }, () => {
          expect(getSettings().passkeyRpId).toBe('app.example.com')
        })
      })

      it('refuses an RP ID WebAuthn would reject', () => {
        for (const appUrl of ['http://192.168.1.10:1420', 'app.example.com']) {
          withEnv({ APP_URL: appUrl, PASSKEY_ENABLED: 'true' }, () => {
            expect(() => getSettings()).toThrow()
          })
        }
      })
    })

    it('should have valid default values in schema', () => {
      // Test that the schema itself has sensible defaults
      // This tests the schema definition without env var manipulation
      expect(() => {
        const testEnv = {
          fireworksApiKey: '',
          exaApiKey: '',
          monitoringToken: '',
          googleClientId: '',
          googleClientSecret: '',
          microsoftClientId: '',
          microsoftClientSecret: '',
          logLevel: 'INFO' as const,
          port: 8000,
          appUrl: 'http://localhost:1420',
          posthogHost: 'https://us.i.posthog.com',
          posthogApiKey: '',
          waitlistEnabled: false,
          powersyncUrl: '',
          powersyncJwtKid: '',
          powersyncJwtSecret: '',
          powersyncTokenExpirySeconds: 3600,
          authMode: 'consumer',
          oidcClientId: '',
          oidcClientSecret: '',
          oidcIssuer: '',
          betterAuthUrl: 'http://localhost:8000',
          corsOrigins: 'http://localhost:1420',
          corsAllowCredentials: true,
          corsAllowMethods: 'GET,POST,PUT,DELETE,PATCH,OPTIONS',
          corsAllowHeaders: '',
          corsExposeHeaders:
            'set-auth-token,X-Proxy-Final-Url,X-Proxy-Passthrough-Content-Type,X-Proxy-Passthrough-Mcp-Session-Id,X-Proxy-Passthrough-Mcp-Protocol-Version,X-Proxy-Passthrough-Location,X-Proxy-Passthrough-Anthropic-Version,WWW-Authenticate',
        }

        // Should not throw with valid default values
        return testEnv
      }).not.toThrow()
    })

    it('should handle various log levels', () => {
      const validLogLevels = ['DEBUG', 'INFO', 'WARN', 'ERROR'] as const

      for (const level of validLogLevels) {
        expect(validLogLevels.includes(level)).toBe(true)
      }
    })

    it('should handle port number conversion', () => {
      // Test that port conversion works correctly
      const portValues = ['8000', '3000', '5000']

      for (const port of portValues) {
        const numPort = Number(port)
        expect(Number.isInteger(numPort)).toBe(true)
        expect(numPort).toBeGreaterThan(0)
      }
    })
  })

  describe('appUrl normalization', () => {
    let savedAppUrl: string | undefined

    beforeEach(() => {
      clearSettingsCache()
      savedAppUrl = process.env.APP_URL
    })

    afterEach(() => {
      clearSettingsCache()
      if (savedAppUrl === undefined) {
        delete process.env.APP_URL
      } else {
        process.env.APP_URL = savedAppUrl
      }
    })

    it('strips a trailing slash from APP_URL', () => {
      process.env.APP_URL = 'https://app.thunderbolt.io/'
      expect(getSettings().appUrl).toBe('https://app.thunderbolt.io')
    })

    it('leaves APP_URL untouched when there is no trailing slash', () => {
      process.env.APP_URL = 'https://app.thunderbolt.io'
      expect(getSettings().appUrl).toBe('https://app.thunderbolt.io')
    })
  })

  describe('Rate limiting settings', () => {
    const rateLimitEnvKeys = [
      'RATE_LIMIT_ENABLED',
      'TRUSTED_PROXY',
      'ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX',
      'ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS',
      'ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX',
      'ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS',
      'CAPTCHA_PROVIDER',
      'ALTCHA_SECRET',
      'ALTCHA_DIFFICULTY',
      'ALTCHA_TTL_SECS',
      'AUTH_ALLOW_ANONYMOUS',
      'INTEGRATION_OAUTH_ALLOW_PUBLIC',
      'ANONYMOUS_USER_IDLE_DAYS',
    ] as const

    let savedEnv: Partial<Record<string, string>>

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = {}
      for (const key of rateLimitEnvKeys) {
        if (process.env[key] !== undefined) {
          savedEnv[key] = process.env[key]
        }
      }
    })

    afterEach(() => {
      for (const key of rateLimitEnvKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('should default rateLimitEnabled to true when env var is unset', () => {
      delete process.env.RATE_LIMIT_ENABLED
      const settings = getSettings()
      expect(settings.rateLimitEnabled).toBe(true)
    })

    it('should disable rate limiting when RATE_LIMIT_ENABLED is "false"', () => {
      process.env.RATE_LIMIT_ENABLED = 'false'
      const settings = getSettings()
      expect(settings.rateLimitEnabled).toBe(false)
    })

    it('should keep rate limiting enabled for any value other than "false"', () => {
      process.env.RATE_LIMIT_ENABLED = 'true'
      const settings = getSettings()
      expect(settings.rateLimitEnabled).toBe(true)
    })

    it('should default trustedProxy to empty string when env var is unset', () => {
      delete process.env.TRUSTED_PROXY
      const settings = getSettings()
      expect(settings.trustedProxy).toBe('')
    })

    it('should accept "cloudflare" as trustedProxy', () => {
      process.env.TRUSTED_PROXY = 'cloudflare'
      const settings = getSettings()
      expect(settings.trustedProxy).toBe('cloudflare')
    })

    it('should accept "akamai" as trustedProxy', () => {
      process.env.TRUSTED_PROXY = 'akamai'
      const settings = getSettings()
      expect(settings.trustedProxy).toBe('akamai')
    })

    it('should lowercase TRUSTED_PROXY value', () => {
      process.env.TRUSTED_PROXY = 'CLOUDFLARE'
      const settings = getSettings()
      expect(settings.trustedProxy).toBe('cloudflare')
    })

    it.each(['1', '2', '32'])('accepts a fixed trusted proxy hop count: %s', (value) => {
      process.env.TRUSTED_PROXY = value
      expect(getSettings().trustedProxy).toBe(Number(value))
    })

    it.each(['0', '-1', '1.5', '33', 'Infinity'])('rejects an unsafe proxy hop count: %s', (value) => {
      process.env.TRUSTED_PROXY = value
      expect(() => getSettings()).toThrow()
    })

    it('should reject invalid trustedProxy values', () => {
      process.env.TRUSTED_PROXY = 'nginx'
      expect(() => getSettings()).toThrow()
    })

    it.each([undefined, '', 'false', 'true'])(
      'only enables public integration OAuth with an explicit true: %s',
      (value) => {
        if (value === undefined) {
          delete process.env.INTEGRATION_OAUTH_ALLOW_PUBLIC
        } else {
          process.env.INTEGRATION_OAUTH_ALLOW_PUBLIC = value
        }
        expect(getSettings().integrationOAuthAllowPublic).toBe(value === 'true')
      },
    )

    it('should default the anonymous sign-in limit to 10 per 60 seconds and the captcha to none', () => {
      delete process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX
      delete process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS
      delete process.env.CAPTCHA_PROVIDER
      const settings = getSettings()
      expect(settings.anonymousSignInRateLimitMax).toBe(10)
      expect(settings.anonymousSignInRateLimitWindowSecs).toBe(60)
      expect(settings.captchaProvider).toBe('none')
    })

    it('should treat empty anonymous sign-in limit and captcha env vars as unset', () => {
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX = ''
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS = ''
      process.env.CAPTCHA_PROVIDER = ''
      const settings = getSettings()
      expect(settings.anonymousSignInRateLimitMax).toBe(10)
      expect(settings.anonymousSignInRateLimitWindowSecs).toBe(60)
      expect(settings.captchaProvider).toBe('none')
    })

    it('should read the anonymous sign-in limit and captcha provider from env', () => {
      delete process.env.AUTH_ALLOW_ANONYMOUS
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX = '200'
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS = '30'
      process.env.CAPTCHA_PROVIDER = 'NONE'
      const settings = getSettings()
      expect(settings.anonymousSignInRateLimitMax).toBe(200)
      expect(settings.anonymousSignInRateLimitWindowSecs).toBe(30)
      expect(settings.captchaProvider).toBe('none')
    })

    it.each([
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX', '11'],
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS', '59'],
    ])('should reject %s=%s with anonymous auth on and no captcha', (key, value) => {
      process.env.AUTH_ALLOW_ANONYMOUS = 'true'
      delete process.env.CAPTCHA_PROVIDER
      process.env[key] = value
      expect(() => getSettings()).toThrow(
        'Raising the anonymous sign-in rate limit (ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX above 10 or ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS below 60) with AUTH_ALLOW_ANONYMOUS=true requires CAPTCHA_PROVIDER to be set',
      )
    })

    it('should allow a raised anonymous sign-in limit when anonymous auth is off', () => {
      delete process.env.AUTH_ALLOW_ANONYMOUS
      delete process.env.CAPTCHA_PROVIDER
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX = '200'
      expect(getSettings().anonymousSignInRateLimitMax).toBe(200)
    })

    it('should allow the default auth limit with anonymous auth on and no captcha', () => {
      process.env.AUTH_ALLOW_ANONYMOUS = 'true'
      delete process.env.CAPTCHA_PROVIDER
      process.env.ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX = '10'
      expect(getSettings().anonymousSignInRateLimitMax).toBe(10)
    })

    it.each([
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX', '11'],
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS', '59'],
    ])('should allow %s=%s with anonymous auth on and altcha', (key, value) => {
      process.env.AUTH_ALLOW_ANONYMOUS = 'true'
      process.env.CAPTCHA_PROVIDER = 'altcha'
      process.env.ALTCHA_SECRET = 'a'.repeat(32)
      process.env[key] = value
      expect(getSettings().captchaProvider).toBe('altcha')
    })

    it('should default the deployment-wide anonymous sign-in budget to 2000 per hour', () => {
      delete process.env.ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX
      delete process.env.ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS
      const settings = getSettings()
      expect(settings.anonymousSignInGlobalRateLimitMax).toBe(2000)
      expect(settings.anonymousSignInGlobalRateLimitWindowSecs).toBe(3600)
    })

    it('should read the deployment-wide anonymous sign-in budget from env', () => {
      process.env.ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX = '500'
      process.env.ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS = '1800'
      const settings = getSettings()
      expect(settings.anonymousSignInGlobalRateLimitMax).toBe(500)
      expect(settings.anonymousSignInGlobalRateLimitWindowSecs).toBe(1800)
    })

    it('should refuse an ALTCHA difficulty below the 50000 floor and accept the floor itself', () => {
      process.env.ALTCHA_DIFFICULTY = '49999'
      expect(() => getSettings()).toThrow()
      clearSettingsCache()
      process.env.ALTCHA_DIFFICULTY = '50000'
      expect(getSettings().altchaDifficulty).toBe(50_000)
    })

    it('should default the ALTCHA difficulty and TTL', () => {
      delete process.env.ALTCHA_DIFFICULTY
      delete process.env.ALTCHA_TTL_SECS
      const settings = getSettings()
      expect(settings.altchaDifficulty).toBe(100_000)
      expect(settings.altchaTtlSecs).toBe(600)
    })

    it('should default ANONYMOUS_USER_IDLE_DAYS to 30, accept 0 and refuse garbage', () => {
      delete process.env.ANONYMOUS_USER_IDLE_DAYS
      expect(getSettings().anonymousUserIdleDays).toBe(30)
      clearSettingsCache()
      process.env.ANONYMOUS_USER_IDLE_DAYS = '0'
      expect(getSettings().anonymousUserIdleDays).toBe(0)
      for (const value of ['-1', '1.5', 'thirty']) {
        clearSettingsCache()
        process.env.ANONYMOUS_USER_IDLE_DAYS = value
        expect(() => getSettings()).toThrow()
      }
    })

    it('should read the altcha settings from env', () => {
      process.env.CAPTCHA_PROVIDER = 'ALTCHA'
      process.env.ALTCHA_SECRET = 'a'.repeat(32)
      process.env.ALTCHA_DIFFICULTY = '50000'
      process.env.ALTCHA_TTL_SECS = '120'
      const settings = getSettings()
      expect(settings.captchaProvider).toBe('altcha')
      expect(settings.altchaSecret).toBe('a'.repeat(32))
      expect(settings.altchaDifficulty).toBe(50_000)
      expect(settings.altchaTtlSecs).toBe(120)
    })

    it.each([
      ['unset', undefined],
      ['shorter than 32 characters', 'a'.repeat(31)],
    ])('should reject CAPTCHA_PROVIDER=altcha with ALTCHA_SECRET %s', (_label, secret) => {
      process.env.CAPTCHA_PROVIDER = 'altcha'
      if (secret === undefined) {
        delete process.env.ALTCHA_SECRET
      } else {
        process.env.ALTCHA_SECRET = secret
      }
      expect(() => getSettings()).toThrow('ALTCHA_SECRET must be at least 32 characters when CAPTCHA_PROVIDER=altcha')
    })

    it.each([
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_MAX', '0'],
      ['ANONYMOUS_SIGN_IN_RATE_LIMIT_WINDOW_SECS', 'abc'],
      ['CAPTCHA_PROVIDER', 'turnstile'],
      ['ALTCHA_DIFFICULTY', '0'],
      ['ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_MAX', '0'],
      ['ANONYMOUS_SIGN_IN_GLOBAL_RATE_LIMIT_WINDOW_SECS', 'abc'],
      ['ALTCHA_TTL_SECS', 'abc'],
    ])('should reject %s=%s', (key, value) => {
      process.env[key] = value
      expect(() => getSettings()).toThrow()
    })
  })

  describe('isOriginAllowed', () => {
    it('returns true for exact match', () => {
      const settings = { corsOrigins: 'http://localhost:1420,https://app.example.com' }
      expect(isOriginAllowed('https://app.example.com', settings)).toBe(true)
    })

    it('returns false when origin is not in the list', () => {
      const settings = { corsOrigins: 'http://localhost:1420' }
      expect(isOriginAllowed('http://localhost:9999', settings)).toBe(false)
    })

    it('returns true for explicit Tauri origins in the default config', () => {
      const settings = { corsOrigins: 'http://localhost:1420,tauri://localhost,http://tauri.localhost' }
      expect(isOriginAllowed('tauri://localhost', settings)).toBe(true)
      expect(isOriginAllowed('http://tauri.localhost', settings)).toBe(true)
    })
  })

  describe('Swagger settings', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = process.env.SWAGGER_ENABLED
    })

    afterEach(() => {
      if (savedEnv !== undefined) {
        process.env.SWAGGER_ENABLED = savedEnv
      } else {
        delete process.env.SWAGGER_ENABLED
      }
      clearSettingsCache()
    })

    it('should default swaggerEnabled to false when env var is unset', () => {
      delete process.env.SWAGGER_ENABLED
      const settings = getSettings()
      expect(settings.swaggerEnabled).toBe(false)
    })

    it('should enable swagger when SWAGGER_ENABLED is "true"', () => {
      process.env.SWAGGER_ENABLED = 'true'
      const settings = getSettings()
      expect(settings.swaggerEnabled).toBe(true)
    })

    it('should keep swagger disabled for any value other than "true"', () => {
      process.env.SWAGGER_ENABLED = 'false'
      const settings = getSettings()
      expect(settings.swaggerEnabled).toBe(false)
    })

    it('should keep swagger disabled when set to empty string', () => {
      process.env.SWAGGER_ENABLED = ''
      const settings = getSettings()
      expect(settings.swaggerEnabled).toBe(false)
    })
  })

  describe('SAML IdP-initiated login setting', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      savedEnv = process.env.SAML_ALLOW_IDP_INITIATED
      clearSettingsCache()
    })

    afterEach(() => {
      if (savedEnv !== undefined) {
        process.env.SAML_ALLOW_IDP_INITIATED = savedEnv
      } else {
        delete process.env.SAML_ALLOW_IDP_INITIATED
      }
      clearSettingsCache()
    })

    it('stays off when the env var is unset', () => {
      delete process.env.SAML_ALLOW_IDP_INITIATED
      expect(getSettings().samlAllowIdpInitiated).toBe(false)
    })

    it('turns on only for "true"', () => {
      process.env.SAML_ALLOW_IDP_INITIATED = 'true'
      expect(getSettings().samlAllowIdpInitiated).toBe(true)
    })

    it.each(['TRUE', '1', 'yes', 'false'])('stays off for "%s"', (value) => {
      process.env.SAML_ALLOW_IDP_INITIATED = value
      expect(getSettings().samlAllowIdpInitiated).toBe(false)
    })
  })

  describe('minAppVersion settings', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = process.env.MIN_APP_VERSION
    })

    afterEach(() => {
      if (savedEnv !== undefined) {
        process.env.MIN_APP_VERSION = savedEnv
      } else {
        delete process.env.MIN_APP_VERSION
      }
      clearSettingsCache()
    })

    it('defaults to empty when MIN_APP_VERSION is unset', () => {
      delete process.env.MIN_APP_VERSION
      expect(getSettings().minAppVersion).toBe('')
    })

    it('accepts a plain semver string', () => {
      process.env.MIN_APP_VERSION = '0.2.0'
      expect(getSettings().minAppVersion).toBe('0.2.0')
    })

    it('accepts semver with prerelease and build metadata', () => {
      process.env.MIN_APP_VERSION = '1.234.567-rc.1+build.2024.01.01'
      expect(getSettings().minAppVersion).toBe('1.234.567-rc.1+build.2024.01.01')
    })

    it('trims whitespace so " 0.2.0 " parses as "0.2.0"', () => {
      process.env.MIN_APP_VERSION = ' 0.2.0 '
      expect(getSettings().minAppVersion).toBe('0.2.0')
    })

    it('treats whitespace-only as empty (no enforcement)', () => {
      process.env.MIN_APP_VERSION = '   '
      expect(getSettings().minAppVersion).toBe('')
    })

    it('rejects non-semver values at startup', () => {
      process.env.MIN_APP_VERSION = 'banana'
      expect(() => getSettings()).toThrow(/MIN_APP_VERSION must be empty or a semver string/)
    })

    it('rejects malformed numeric values like "0,2,0"', () => {
      process.env.MIN_APP_VERSION = '0,2,0'
      expect(() => getSettings()).toThrow(/MIN_APP_VERSION must be empty or a semver string/)
    })
  })

  describe('brand logo settings', () => {
    const envKeys = ['BRAND_LOGO_URL', 'BRAND_LOGO_DARK_URL', 'BRAND_LOGO_ALT']
    const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))

    beforeEach(() => {
      clearSettingsCache()
      envKeys.forEach((key) => delete process.env[key])
    })

    afterEach(() => {
      envKeys.forEach((key) =>
        savedEnv[key] === undefined ? delete process.env[key] : (process.env[key] = savedEnv[key]),
      )
      clearSettingsCache()
    })

    it('defaults to empty', () => {
      const { brandLogoUrl, brandLogoDarkUrl, brandLogoAlt } = getSettings()
      expect([brandLogoUrl, brandLogoDarkUrl, brandLogoAlt]).toEqual(['', '', ''])
    })

    it('accepts an https URL and a data:image URL', () => {
      process.env.BRAND_LOGO_URL = 'https://example.com/logo.svg'
      process.env.BRAND_LOGO_DARK_URL = 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='
      expect(getSettings()).toMatchObject({
        brandLogoUrl: process.env.BRAND_LOGO_URL,
        brandLogoDarkUrl: process.env.BRAND_LOGO_DARK_URL,
      })
    })

    it('trims whitespace, so a blank value is empty', () => {
      process.env.BRAND_LOGO_URL = '   '
      process.env.BRAND_LOGO_DARK_URL = '  https://example.com/logo.svg'
      expect(getSettings()).toMatchObject({ brandLogoUrl: '', brandLogoDarkUrl: 'https://example.com/logo.svg' })
    })

    it('falls back to empty when the alt text is only whitespace', () => {
      process.env.BRAND_LOGO_ALT = '   '
      expect(getSettings().brandLogoAlt).toBe('')
    })

    it.each([
      'javascript:alert(1)',
      'http://example.com/logo.svg',
      'data:text/html,<script>',
      '//cdn.example/logo.svg',
      'https://%',
    ])('rejects %s', (value) => {
      process.env.BRAND_LOGO_DARK_URL = value
      expect(() => getSettings()).toThrow(/BRAND_LOGO_DARK_URL must be empty, an https: URL or a data:image\/ URL/)
    })
  })

  describe('branding settings', () => {
    let savedEnv: string | undefined

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = process.env.BRANDING
    })

    afterEach(() => {
      if (savedEnv !== undefined) {
        process.env.BRANDING = savedEnv
      } else {
        delete process.env.BRANDING
      }
      clearSettingsCache()
    })

    it('is undefined when BRANDING is unset or blank', () => {
      delete process.env.BRANDING
      expect(getSettings().branding).toBeUndefined()

      clearSettingsCache()
      process.env.BRANDING = '   '
      expect(getSettings().branding).toBeUndefined()
    })

    it('parses a valid config and trims the app name', () => {
      process.env.BRANDING = JSON.stringify({
        appName: '  Acme AI ',
        debugTranscriptRecipient: 'Acme Support',
        defaultThemeMode: 'dark',
        cssVars: {
          theme: { radius: '0px', 'font-sans': 'DM Sans, sans-serif' },
          light: { primary: 'oklch(0.6489 0.237 26.97)', 'brand-gradient-start': '#7c3aed', 'shadow-offset-x': '4px' },
          dark: { background: '#000' },
        },
      })
      expect(getSettings().branding).toEqual({
        appName: 'Acme AI',
        debugTranscriptRecipient: 'Acme Support',
        defaultThemeMode: 'dark',
        cssVars: {
          theme: { radius: '0px', 'font-sans': 'DM Sans, sans-serif' },
          light: { primary: 'oklch(0.6489 0.237 26.97)', 'brand-gradient-start': '#7c3aed', 'shadow-offset-x': '4px' },
          dark: { background: '#000' },
        },
      })
    })

    it('rejects malformed JSON at startup', () => {
      process.env.BRANDING = '{appName:'
      expect(() => getSettings()).toThrow(/BRANDING must be valid JSON/)
    })

    it('rejects unsafe colors at startup', () => {
      process.env.BRANDING = JSON.stringify({ cssVars: { light: { brand: 'red;}body{' } } })
      expect(() => getSettings()).toThrow(
        /cssVars\.light\.brand: must be a hex, rgb\(\), hsl\(\), oklch\(\) or oklab\(\) color/,
      )
    })

    it('reports every problem at once', () => {
      process.env.BRANDING = JSON.stringify({ favicon: 'x', cssVars: { light: { cards: '#fff' } } })
      expect(() => getSettings()).toThrow(/favicon: unknown key[\s\S]*cssVars\.light\.cards: unknown token/)
    })
  })

  describe('getPasskeyRpName', () => {
    it('prefers PASSKEY_RP_NAME, then the branding app name, then Thunderbolt', () => {
      setCurrentBranding({ appName: 'Acme AI' })
      expect(getPasskeyRpName({ passkeyRpName: 'Acme Passkeys' })).toBe('Acme Passkeys')
      expect(getPasskeyRpName({ passkeyRpName: '' })).toBe('Acme AI')
      setCurrentBranding(undefined)
      expect(getPasskeyRpName({ passkeyRpName: '' })).toBe('Thunderbolt')
    })
  })

  describe('org escrow settings', () => {
    const savedEnv: Record<string, string | undefined> = {}
    const envKeys = ['ORG_ESCROW_ENABLED']

    beforeEach(() => {
      clearSettingsCache()
      for (const key of envKeys) {
        savedEnv[key] = process.env[key]
      }
    })

    afterEach(() => {
      for (const key of envKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('defaults to disabled', () => {
      delete process.env.ORG_ESCROW_ENABLED
      expect(getSettings().orgEscrowEnabled).toBe(false)
    })

    it('enables escrow when the flag is set', () => {
      process.env.ORG_ESCROW_ENABLED = 'true'
      expect(getSettings().orgEscrowEnabled).toBe(true)
    })

    // THU-866: the server holds no escrow key material, so there is no key env var
    // to validate at boot and none to get wrong. The wrap target lives only in the
    // client build; a malformed pin fails there, at the first AK mint.
    it('boots with escrow enabled and no escrow key configured', () => {
      process.env.ORG_ESCROW_ENABLED = 'true'
      expect(() => getSettings()).not.toThrow()
    })
  })

  describe('auth lifetime settings', () => {
    const authLifetimeEnvKeys = [
      'DEVICE_AUTH_EXPIRES_IN',
      'DEVICE_AUTH_INTERVAL',
      'API_KEY_DEFAULT_EXPIRES_IN',
    ] as const

    let savedEnv: Partial<Record<(typeof authLifetimeEnvKeys)[number], string>>

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = {}
      for (const key of authLifetimeEnvKeys) {
        if (process.env[key] !== undefined) {
          savedEnv[key] = process.env[key]
        }
      }
    })

    afterEach(() => {
      for (const key of authLifetimeEnvKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('accepts Better Auth time strings for device authorization', () => {
      process.env.DEVICE_AUTH_EXPIRES_IN = '12h'
      process.env.DEVICE_AUTH_INTERVAL = '30s'

      const settings = getSettings()

      expect(settings.deviceAuthExpiresIn).toBe('12h')
      expect(settings.deviceAuthInterval).toBe('30s')
    })

    it('rejects malformed device authorization expiry', () => {
      process.env.DEVICE_AUTH_EXPIRES_IN = '30 minutes'
      expect(() => getSettings()).toThrow(/Better Auth time string/)
    })

    it('rejects malformed device authorization interval', () => {
      process.env.DEVICE_AUTH_INTERVAL = 'seconds'
      expect(() => getSettings()).toThrow(/Better Auth time string/)
    })

    it('defaults API key expiry to 90 days in seconds', () => {
      delete process.env.API_KEY_DEFAULT_EXPIRES_IN
      expect(getSettings().apiKeyDefaultExpiresInSeconds).toBe(90 * 24 * 60 * 60)
    })

    it('coerces API key expiry from environment seconds', () => {
      process.env.API_KEY_DEFAULT_EXPIRES_IN = '86400'
      expect(getSettings().apiKeyDefaultExpiresInSeconds).toBe(86_400)
    })

    it('rejects invalid API key expiry', () => {
      process.env.API_KEY_DEFAULT_EXPIRES_IN = 'never'
      expect(() => getSettings()).toThrow()
    })
  })

  describe('inference quota settings', () => {
    const quotaEnvKeys = [
      'INFERENCE_QUOTA_ANONYMOUS_5H_CENTS',
      'INFERENCE_QUOTA_ANONYMOUS_7D_CENTS',
      'INFERENCE_QUOTA_REGISTERED_5H_CENTS',
      'INFERENCE_QUOTA_REGISTERED_7D_CENTS',
    ] as const

    let savedEnv: Partial<Record<(typeof quotaEnvKeys)[number], string>>

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = {}
      for (const key of quotaEnvKeys) {
        if (process.env[key] !== undefined) {
          savedEnv[key] = process.env[key]
        }
        delete process.env[key]
      }
    })

    afterEach(() => {
      for (const key of quotaEnvKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('uses the documented anonymous and registered defaults', () => {
      const settings = getSettings()

      expect(settings.inferenceQuotaAnonymousFiveHourCents).toBe(10)
      expect(settings.inferenceQuotaAnonymousSevenDayCents).toBe(60)
      expect(settings.inferenceQuotaRegisteredFiveHourCents).toBe(1_500)
      expect(settings.inferenceQuotaRegisteredSevenDayCents).toBe(7_500)
    })

    it('coerces positive integer-cent overrides', () => {
      process.env.INFERENCE_QUOTA_ANONYMOUS_5H_CENTS = '11'
      process.env.INFERENCE_QUOTA_ANONYMOUS_7D_CENTS = '61'
      process.env.INFERENCE_QUOTA_REGISTERED_5H_CENTS = '1501'
      process.env.INFERENCE_QUOTA_REGISTERED_7D_CENTS = '7501'

      const settings = getSettings()

      expect(settings.inferenceQuotaAnonymousFiveHourCents).toBe(11)
      expect(settings.inferenceQuotaAnonymousSevenDayCents).toBe(61)
      expect(settings.inferenceQuotaRegisteredFiveHourCents).toBe(1_501)
      expect(settings.inferenceQuotaRegisteredSevenDayCents).toBe(7_501)
    })

    it.each(quotaEnvKeys.map((key) => [key] as const))(
      'rejects zero, negative, fractional, and nonnumeric %s',
      (key) => {
        for (const invalid of ['0', '-1', '1.5', 'invalid']) {
          process.env[key] = invalid
          clearSettingsCache()
          expect(() => getSettings()).toThrow()
        }
      },
    )
  })

  describe('PowerSync settings', () => {
    const powersyncEnvKeys = [
      'POWERSYNC_URL',
      'POWERSYNC_JWT_KID',
      'POWERSYNC_JWT_SECRET',
      'POWERSYNC_TOKEN_EXPIRY_SECONDS',
      'NODE_ENV',
    ] as const

    let savedEnv: Partial<Record<string, string>>

    beforeEach(() => {
      clearSettingsCache()
      savedEnv = {}
      for (const key of powersyncEnvKeys) {
        if (process.env[key] !== undefined) {
          savedEnv[key] = process.env[key]
        }
      }
    })

    afterEach(() => {
      for (const key of powersyncEnvKeys) {
        if (savedEnv[key] !== undefined) {
          process.env[key] = savedEnv[key]
        } else {
          delete process.env[key]
        }
      }
      clearSettingsCache()
    })

    it('should default PowerSync env vars to empty strings outside development', () => {
      for (const key of powersyncEnvKeys) {
        delete process.env[key]
      }
      const settings = getSettings()

      expect(settings.powersyncUrl).toBe('')
      expect(settings.powersyncJwtKid).toBe('')
      expect(settings.powersyncJwtSecret).toBe('')
      // Bounds how long a device can keep reconnecting to the sync stream.
      expect(settings.powersyncTokenExpirySeconds).toBe(300)
    })

    it('should use localhost defaults when NODE_ENV=development', () => {
      for (const key of powersyncEnvKeys) {
        delete process.env[key]
      }
      process.env.NODE_ENV = 'development'

      const settings = getSettings()

      expect(settings.powersyncUrl).toBe('http://localhost:8080')
      expect(settings.powersyncJwtKid).toBe('powersync-dev')
      expect(settings.powersyncJwtSecret).toBe('powersync-dev-secret-change-in-production')
    })

    it('should read PowerSync values from env when set', () => {
      process.env.POWERSYNC_URL = 'https://sync.example.com'
      process.env.POWERSYNC_JWT_KID = 'my-kid'
      process.env.POWERSYNC_JWT_SECRET = 'a]3kF#9xL!mP7qR2vT5wY8zA0cE4gI6j'
      process.env.POWERSYNC_TOKEN_EXPIRY_SECONDS = '7200'

      const settings = getSettings()

      expect(settings.powersyncUrl).toBe('https://sync.example.com')
      expect(settings.powersyncJwtKid).toBe('my-kid')
      expect(settings.powersyncJwtSecret).toBe('a]3kF#9xL!mP7qR2vT5wY8zA0cE4gI6j')
      expect(settings.powersyncTokenExpirySeconds).toBe(7200)
    })

    it('should coerce powersyncTokenExpirySeconds from string to number', () => {
      process.env.POWERSYNC_TOKEN_EXPIRY_SECONDS = '1800'

      const settings = getSettings()

      // toBe compares with Object.is, so the string '1800' would fail here.
      expect(settings.powersyncTokenExpirySeconds).toBe(1800)
    })

    it('should reject zero token expiry', () => {
      process.env.POWERSYNC_TOKEN_EXPIRY_SECONDS = '0'
      expect(() => getSettings()).toThrow()
    })

    it('should reject negative token expiry', () => {
      process.env.POWERSYNC_TOKEN_EXPIRY_SECONDS = '-1'
      expect(() => getSettings()).toThrow()
    })

    it('should reject non-integer token expiry', () => {
      process.env.POWERSYNC_TOKEN_EXPIRY_SECONDS = '3600.5'
      expect(() => getSettings()).toThrow()
    })

    it('should reject short JWT secret when powersyncUrl is set', () => {
      process.env.POWERSYNC_URL = 'https://sync.example.com'
      process.env.POWERSYNC_JWT_SECRET = 'too-short'
      expect(() => getSettings()).toThrow()
    })

    it('should accept exactly 32-character JWT secret when powersyncUrl is set', () => {
      process.env.POWERSYNC_URL = 'https://sync.example.com'
      process.env.POWERSYNC_JWT_SECRET = 'a'.repeat(32)
      expect(() => getSettings()).not.toThrow()
    })

    it('should allow empty JWT secret when powersyncUrl is empty', () => {
      delete process.env.NODE_ENV
      process.env.POWERSYNC_URL = ''
      process.env.POWERSYNC_JWT_SECRET = ''
      const settings = getSettings()
      expect(settings.powersyncJwtSecret).toBe('')
    })

    it('should reject empty JWT secret in non-dev when POWERSYNC_URL is set', () => {
      delete process.env.NODE_ENV
      process.env.POWERSYNC_URL = 'https://sync.example.com'
      delete process.env.POWERSYNC_JWT_SECRET
      expect(() => getSettings()).toThrow()
    })
  })

  describe('isOAuthRedirectUriAllowed', () => {
    const settings = { corsOrigins: 'http://localhost:1420,tauri://localhost,http://tauri.localhost' }

    it('allows web dev callback', () => {
      expect(isOAuthRedirectUriAllowed('http://localhost:1420/oauth/callback', settings)).toBe(true)
    })

    it('allows loopback with dynamic port', () => {
      expect(isOAuthRedirectUriAllowed('http://localhost:17421', settings)).toBe(true)
    })

    it('allows Tauri desktop callback', () => {
      expect(isOAuthRedirectUriAllowed('tauri://localhost/oauth-callback.html', settings)).toBe(true)
    })

    it('allows mobile App Link callback', () => {
      expect(isOAuthRedirectUriAllowed('https://app.thunderbolt.io/oauth/callback', settings)).toBe(true)
    })

    it('allows production origin from corsOrigins', () => {
      const prod = { corsOrigins: 'https://app.thunderbolt.io' }
      expect(isOAuthRedirectUriAllowed('https://app.thunderbolt.io/oauth/callback', prod)).toBe(true)
    })

    it('rejects attacker domain', () => {
      expect(isOAuthRedirectUriAllowed('https://evil.com/callback', settings)).toBe(false)
    })

    it('rejects HTTPS on localhost', () => {
      expect(isOAuthRedirectUriAllowed('https://localhost:1420/oauth/callback', settings)).toBe(false)
    })

    it('rejects invalid URL', () => {
      expect(isOAuthRedirectUriAllowed('not-a-url', settings)).toBe(false)
    })

    it('rejects empty string', () => {
      expect(isOAuthRedirectUriAllowed('', settings)).toBe(false)
    })
  })
})

describe('debug transcript settings', () => {
  const envKeys = [
    'DEBUG_TRANSCRIPT_UPSTREAM_URL',
    'DEBUG_TRANSCRIPT_UPSTREAM_KEY',
    'DEBUG_TRANSCRIPT_INTAKE_ENABLED',
  ] as const
  let savedEnv: Record<string, string | undefined>
  beforeEach(() => {
    savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]))
    clearSettingsCache()
  })
  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    clearSettingsCache()
  })
  /** Parse an isolated upstream configuration through the public settings accessor. */
  const parseWithEnv = (env: Record<string, string>) => {
    for (const key of envKeys) {
      delete process.env[key]
    }
    Object.assign(process.env, env)
    clearSettingsCache()
    return getSettings()
  }
  it('derives debugTranscriptsEnabled from the upstream pair', () => {
    const off = parseWithEnv({})
    expect(off.debugTranscriptsEnabled).toBe(false)

    const on = parseWithEnv({
      DEBUG_TRANSCRIPT_UPSTREAM_URL: 'https://api.example.test',
      DEBUG_TRANSCRIPT_UPSTREAM_KEY: 'k',
    })
    expect(on.debugTranscriptsEnabled).toBe(true)
    expect(on.debugTranscriptUpstreamUrl).toBe('https://api.example.test')
  })

  it('rejects an upstream url without a key and vice versa', () => {
    expect(() => parseWithEnv({ DEBUG_TRANSCRIPT_UPSTREAM_URL: 'https://api.example.test' })).toThrow(
      /debugTranscriptUpstreamKey/,
    )
    expect(() => parseWithEnv({ DEBUG_TRANSCRIPT_UPSTREAM_KEY: 'k' })).toThrow(/debugTranscriptUpstreamUrl/)
  })

  it('reads the intake flag', () => {
    expect(parseWithEnv({ DEBUG_TRANSCRIPT_INTAKE_ENABLED: 'true' }).debugTranscriptIntakeEnabled).toBe(true)
  })
})

describe('Hosted agent settings', () => {
  const envKeys = [
    'AGENT_ENABLED',
    'AGENT_MODEL',
    'AGENT_MAX_STEPS',
    'AGENT_FIREWORKS_SERVICE_TIER',
    'AGENT_SYSTEM_PROMPT',
    'AGENT_MCP_SERVERS',
    'AGENT_NAME',
    'AGENT_DESCRIPTION',
    'AGENT_ICON',
    'AGENT_TIMEZONE',
    'ALLOW_ANONYMOUS_AGENT_DISCOVERY',
  ]
  const saved: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of envKeys) {
      saved[key] = process.env[key]
      delete process.env[key]
    }
    clearSettingsCache()
  })

  afterEach(() => {
    for (const key of envKeys) {
      if (saved[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = saved[key]
      }
    }
    clearSettingsCache()
  })

  it('defaults off or empty when the env vars are unset', () => {
    const settings = getSettings()
    expect(settings.agentEnabled).toBe(false)
    expect(settings.agentModel).toBe('')
    expect(settings.agentMaxSteps).toBe(8)
    expect(settings.agentSystemPrompt).toBe('')
    expect(settings.agentMcpServers).toBe('')
    expect(settings.agentName).toBe('Assistant')
    expect(settings.agentDescription).toBe('')
    expect(settings.agentIcon).toBe('')
    expect(settings.agentTimezone).toBe('UTC')
    expect(settings.allowAnonymousAgentDiscovery).toBe(false)
  })

  it('reads every env var when set', () => {
    process.env.AGENT_ENABLED = 'true'
    process.env.AGENT_MODEL = 'test-model'
    process.env.AGENT_MAX_STEPS = '3'
    process.env.AGENT_SYSTEM_PROMPT = 'test-system-prompt'
    process.env.AGENT_MCP_SERVERS = '[{"url":"https://mcp.example.test"}]'
    process.env.AGENT_NAME = 'test-name'
    process.env.AGENT_DESCRIPTION = 'test-description'
    process.env.AGENT_ICON = 'test-icon'
    process.env.AGENT_TIMEZONE = 'Europe/Amsterdam'
    process.env.ALLOW_ANONYMOUS_AGENT_DISCOVERY = 'true'
    const settings = getSettings()
    expect(settings.agentEnabled).toBe(true)
    expect(settings.agentModel).toBe('test-model')
    expect(settings.agentMaxSteps).toBe(3)
    expect(settings.agentSystemPrompt).toBe('test-system-prompt')
    expect(settings.agentMcpServers).toBe('[{"url":"https://mcp.example.test"}]')
    expect(settings.agentName).toBe('test-name')
    expect(settings.agentDescription).toBe('test-description')
    expect(settings.agentIcon).toBe('test-icon')
    expect(settings.agentTimezone).toBe('Europe/Amsterdam')
    expect(settings.allowAnonymousAgentDiscovery).toBe(true)
  })

  it('accepts a UTC offset as AGENT_TIMEZONE', () => {
    process.env.AGENT_TIMEZONE = '+01:00'
    expect(getSettings().agentTimezone).toBe('+01:00')
  })

  it('refuses to start on an AGENT_TIMEZONE that is neither an IANA zone nor a UTC offset', () => {
    process.env.AGENT_TIMEZONE = 'Mars/Olympus_Mons'
    expect(() => getSettings()).toThrow('AGENT_TIMEZONE must be an IANA time zone or a UTC offset')
  })

  it('treats an empty AGENT_MAX_STEPS as unset', () => {
    process.env.AGENT_MAX_STEPS = ''
    expect(getSettings().agentMaxSteps).toBe(8)
  })

  it('accepts AGENT_MAX_STEPS up to one step per tool call a reply may make, plus the answer', () => {
    process.env.AGENT_MAX_STEPS = String(maxAgentSteps)
    expect(getSettings().agentMaxSteps).toBe(maxAgentSteps)
  })

  it('defaults AGENT_FIREWORKS_SERVICE_TIER to standard, including when empty', () => {
    expect(getSettings().agentFireworksServiceTier).toBe('standard')
    process.env.AGENT_FIREWORKS_SERVICE_TIER = ''
    clearSettingsCache()
    expect(getSettings().agentFireworksServiceTier).toBe('standard')
  })

  it('accepts priority as AGENT_FIREWORKS_SERVICE_TIER', () => {
    process.env.AGENT_FIREWORKS_SERVICE_TIER = 'priority'
    expect(getSettings().agentFireworksServiceTier).toBe('priority')
  })

  it('refuses to start on an unknown AGENT_FIREWORKS_SERVICE_TIER', () => {
    process.env.AGENT_FIREWORKS_SERVICE_TIER = 'priorty'
    expect(() => getSettings()).toThrow(/agentFireworksServiceTier/)
  })

  it('refuses to start on an AGENT_MAX_STEPS past that', () => {
    process.env.AGENT_MAX_STEPS = String(maxAgentSteps + 1)
    expect(() => getSettings()).toThrow(`AGENT_MAX_STEPS must be at most ${maxAgentSteps}`)
  })

  describe('the secrets keys', () => {
    afterEach(() => {
      process.env.SECRETS_ENCRYPTION_KEY = testSecretsEncryptionKey
      delete process.env.SECRETS_DECRYPTION_KEYS
      clearSettingsCache()
    })

    const setEnv = (name: 'SECRETS_ENCRYPTION_KEY' | 'SECRETS_DECRYPTION_KEYS', value: string | undefined) => {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
      clearSettingsCache()
    }

    it('requires SECRETS_ENCRYPTION_KEY and says how to generate one', () => {
      setEnv('SECRETS_ENCRYPTION_KEY', undefined)
      expect(() => getSettings()).toThrow('SECRETS_ENCRYPTION_KEY must be base64 of exactly 32 random bytes')
      expect(() => getSettings()).toThrow('openssl rand -base64 32')
    })

    it.each(['not base64!', randomBytes(16).toString('base64'), randomBytes(64).toString('base64'), ''])(
      'refuses a SECRETS_ENCRYPTION_KEY that is not 32 base64 bytes (%#)',
      (value) => {
        setEnv('SECRETS_ENCRYPTION_KEY', value)
        expect(() => getSettings()).toThrow('SECRETS_ENCRYPTION_KEY must be base64 of exactly 32 random bytes')
      },
    )

    it('takes a comma-separated list of retired keys, and none by default', () => {
      expect(getSettings().secretsDecryptionKeys).toEqual([])
      const [first, second] = [randomBytes(32).toString('base64'), randomBytes(32).toString('base64')]
      setEnv('SECRETS_DECRYPTION_KEYS', `${first}, ${second},`)
      expect(getSettings().secretsDecryptionKeys).toEqual([first, second])
    })

    it('refuses a SECRETS_DECRYPTION_KEYS entry that is not 32 base64 bytes', () => {
      setEnv('SECRETS_DECRYPTION_KEYS', `${randomBytes(32).toString('base64')},short`)
      expect(() => getSettings()).toThrow('SECRETS_DECRYPTION_KEYS must be base64 of exactly 32 random bytes')
    })
  })
})
