/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defineConfig, devices } from '@playwright/test'
import baseConfig, { adminBackendPort, samlBackendPort } from './playwright.config'
import { getChromeLaunchOptions } from './scripts/chrome'

const isMac = (process.env.EXTENDED_PLATFORM ?? process.platform) === 'darwin'
process.env.E2E_EXTENDED_WEBKIT_PERSISTENT = String(isMac)
process.env.E2E_EXTENDED_MCP = 'true'
const browsers = isMac
  ? [
      { name: 'webkit-desktop', device: devices['Desktop Safari'] },
      { name: 'webkit-iphone', device: devices['iPhone 13'] },
    ]
  : [
      { name: 'chromium-desktop', device: { ...devices['Desktop Chrome'], launchOptions: getChromeLaunchOptions() } },
      { name: 'chromium-mobile', device: { ...devices['Pixel 7'], launchOptions: getChromeLaunchOptions() } },
      { name: 'firefox-desktop', device: devices['Desktop Firefox'] },
      { name: 'firefox-mobile', device: { ...devices['Desktop Firefox'], viewport: { width: 390, height: 844 } } },
    ]

const webServers = Array.isArray(baseConfig.webServer) ? baseConfig.webServer : [baseConfig.webServer]

/** Require real container endpoints before running the Linux extended suite. */
const requiredExtendedEnv = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required for Linux extended tests`)
  return value
}

const databaseEnv = isMac
  ? undefined
  : {
      DATABASE_DRIVER: 'postgres',
      DATABASE_URL: requiredExtendedEnv('EXTENDED_DATABASE_URL'),
      POWERSYNC_URL: requiredExtendedEnv('EXTENDED_POWERSYNC_URL'),
      POWERSYNC_JWT_SECRET: 'enterprise-thunderbolt-powersync-jwt-default-secret',
      POWERSYNC_JWT_KID: 'enterprise-powersync',
      SKIP_MIGRATIONS: 'true',
    }

export default defineConfig({
  ...baseConfig,
  // Persistent WebKit profiles share OPFS per origin and every test wipes it on start (e2e/test.ts), so parallel
  // workers would delete each other's databases, so the extended suite keeps one worker.
  workers: 1,
  retries: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    ...baseConfig.use,
    // The CI upload step strips network records and action parameters from traces.
    trace: { mode: 'retain-on-failure', snapshots: false, screenshots: false, sources: false, attachments: false },
    video: 'retain-on-failure',
    screenshot: 'off',
    storageState: undefined,
  },
  projects: [
    // Without `admin-narrow`: each device sets its own viewport, so it would only repeat `admin`.
    ...(baseConfig.projects
      ?.filter((project) => project.name !== 'admin-narrow')
      .flatMap((project) =>
        browsers.map(({ name, device }) => ({
          ...project,
          name: `${project.name}-${name}`,
          // Drop the base project's Chrome executablePath; only the Chromium devices set their own.
          use: { ...project.use, launchOptions: {}, ...device, baseURL: project.use?.baseURL },
        })),
      ) ?? []),
    {
      name: `extended-real-${browsers[0].name}`,
      testMatch: /\/real-.*\.spec\.ts$/,
      use: { ...browsers[0].device, baseURL: 'http://localhost:1421' },
    },
    {
      name: `extended-sync-${browsers[0].name}`,
      testMatch: /\/sync-.*\.spec\.ts$/,
      use: { ...browsers[0].device, baseURL: 'http://localhost:1424' },
    },
  ],
  webServer: webServers
    .filter((server) => server !== undefined)
    .map((server) => {
      if (!server.command?.startsWith('cd backend')) return server
      // These backends keep their own PGlite database. Each seeds its env `sso` connection under one fixed id, so
      // on the shared Postgres the last backend to boot overwrites the others' provider: the admin backend would
      // point it at the admin IdP, and the OIDC backend leaves the SAML backend with no SAML config. SAML specs
      // need no PowerSync; the OIDC and consumer backends stay on Postgres for the real and sync projects.
      const isolatedPorts = [adminBackendPort, samlBackendPort].map(String)
      const isIsolatedBackend = isolatedPorts.includes(server.env?.PORT ?? '')
      const env = {
        ...server.env,
        ...(isIsolatedBackend ? {} : databaseEnv),
        ANTHROPIC_API_KEY:
          server.env?.AUTH_MODE === 'consumer' ? 'e2e-fake-provider-key' : (process.env.ANTHROPIC_API_KEY ?? ''),
        TINFOIL_API_KEY: process.env.TINFOIL_API_KEY ?? '',
        TINFOIL_ENCLAVE_URL: process.env.TINFOIL_ENCLAVE_URL ?? '',
        EXA_API_KEY: process.env.EXA_API_KEY ?? '',
      }
      if (server.env?.AUTH_MODE === 'oidc') {
        // Keeps a host the base config allows (the admin backend's org MCP fake) beside the real-MCP fake.
        const proxyHosts = [server.env?.TEST_PROXY_ALLOWED_HOSTS, '127.0.0.1:9879'].filter(Boolean).join(',')
        return { ...server, env: { ...env, NODE_ENV: 'test', TEST_PROXY_ALLOWED_HOSTS: proxyHosts } }
      }
      return {
        ...server,
        env,
      }
    }),
})
