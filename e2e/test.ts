/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { isTinfoilAttestationRequest } from './tinfoil-isolation'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, type BrowserContext, type Page } from '@playwright/test'
import { parseDbDiagnostic } from './db-diagnostic'

export { expect, type Page, type Request, type Route } from '@playwright/test'

/** Clear WebKit's cross-profile OPFS before booting the app at this origin. */
export const resetOriginStorage = async (page: Page, origin: string) => {
  const url = new URL('/__e2e_storage_reset__', origin).href
  await page.route(url, (route) => route.fulfill({ status: 200, body: '<!doctype html>' }))
  try {
    await page.goto(url)
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory()
      for await (const name of root.keys()) {
        await root.removeEntry(name, { recursive: true })
      }
    })
  } finally {
    await page.unroute(url)
  }
}

const persistentWebkit = base.extend({
  context: async ({ playwright }, use, testInfo) => {
    const profile = await mkdtemp(join(tmpdir(), 'thunderbolt-extended-webkit-'))
    const videoDir = testInfo.outputPath('videos')
    try {
      await mkdir(videoDir, { recursive: true })
      const context = await playwright.webkit.launchPersistentContext(profile, { recordVideo: { dir: videoDir } })
      try {
        await use(context)
      } finally {
        try {
          if (testInfo.status !== testInfo.expectedStatus) {
            for (const page of context.pages()) {
              const video = page.video()
              if (!video) {
                continue
              }
              await page.close()
              await testInfo.attach('video', { path: await video.path(), contentType: 'video/webm' })
            }
          }
        } finally {
          await context.close()
        }
      }
    } finally {
      await Promise.all([rm(videoDir, { recursive: true, force: true }), rm(profile, { recursive: true, force: true })])
    }
  },
  page: async ({ context, baseURL }, use, testInfo) => {
    const page = context.pages()[0] ?? (await context.newPage())
    const diagnostics: string[] = []
    const dbDiagnostics = { readiness: 'missing', query: 'missing' }
    if (process.env.VITE_DB_DIAGNOSTIC === 'true') {
      page.on('console', (message) => {
        const diagnostic = parseDbDiagnostic(message.text())
        if (diagnostic) {
          dbDiagnostics[diagnostic.phase] = diagnostic.label
        }
      })
    }
    if (baseURL) {
      // WebKit shares OPFS across persistent profiles, so clear the test origin before app boot.
      const origins = testInfo.project.name.startsWith('min-version-gate-')
        ? [baseURL, 'http://localhost:1423']
        : [baseURL]
      const testOrigins = new Set(origins.map((origin) => new URL(origin).origin))
      for (const origin of origins) {
        await resetOriginStorage(page, origin)
      }
      page.on('worker', (worker) => {
        const path = new URL(worker.url()).pathname
        if (!path.startsWith('/@powersync/') || diagnostics.length >= 20) {
          return
        }
        diagnostics.push(`worker started ${path}`)
        worker.on('close', () => diagnostics.push(`worker closed ${path}`))
      })
      page.on('requestfailed', (request) => {
        const url = new URL(request.url())
        if (request.resourceType() !== 'script' || !testOrigins.has(url.origin) || diagnostics.length >= 20) {
          return
        }
        diagnostics.push(`script failed ${url.pathname}`)
      })
      page.on('response', (response) => {
        const url = new URL(response.url())
        if (!testOrigins.has(url.origin) || diagnostics.length >= 20) {
          return
        }
        if (
          !url.pathname.startsWith('/@powersync/') &&
          (response.request().resourceType() !== 'script' || response.status() < 400)
        ) {
          return
        }
        diagnostics.push(`${response.status()} ${response.headers()['content-type'] ?? 'unknown'} ${url.pathname}`)
      })
    }
    try {
      await use(page)
    } finally {
      if (process.env.VITE_DB_DIAGNOSTIC === 'true') {
        await writeFile(
          testInfo.outputPath('db-diagnostic.json'),
          JSON.stringify({
            status: testInfo.status,
            retry: testInfo.retry,
            ...dbDiagnostics,
          }),
        )
      }
      if (testInfo.status !== testInfo.expectedStatus && diagnostics.length) {
        console.error('[e2e] resource diagnostics:', diagnostics.join(' | '))
      }
    }
  },
})

// Playwright requires the first positional argument to use object destructuring
// even when no fixtures are consumed, and it REJECTS `_` at collection time: the
// root project then reports `First argument must use the object destructuring
// pattern` and collects 0 tests across every file, which the JSON reporter shows
// as a pass. Same pattern (and same lint suppression) as `e2ee/fixtures.ts`.
// eslint-disable-next-line no-empty-pattern
persistentWebkit.afterEach(async ({}, testInfo) => {
  if (process.env.VITE_DB_DIAGNOSTIC !== 'true') {
    return
  }
  await writeFile(
    testInfo.outputPath('db-diagnostic.json'),
    JSON.stringify({ status: testInfo.status, retry: testInfo.retry, readiness: 'missing', query: 'missing' }),
  )
})

const browserTest = process.env.E2E_EXTENDED_WEBKIT_PERSISTENT === 'true' ? persistentWebkit : base

/**
 * Isolate background analytics config and attestation on every page, except attestation in real-provider
 * projects. A standalone install has no app server, so it asks the production one for its analytics key.
 */
export const isolateProviderRequests = async (context: BrowserContext, projectName: string) => {
  // WebKit reports the production server's CORS refusal as a pageerror even though the app catches it.
  await context.route('https://api.thunderbolt.io/v1/posthog/config', (route) => route.fulfill({ json: {} }))
  if (projectName.startsWith('extended-real-')) {
    return
  }
  // WebKit reports native CORS failures as pageerrors even when prewarm catches them.
  await context.route(isTinfoilAttestationRequest, (route) =>
    route.fulfill({ status: 503, json: { error: 'Attestation is disabled in this test project' } }),
  )
}

export const test = browserTest.extend({
  context: async ({ context }, use, testInfo) => {
    await isolateProviderRequests(context, testInfo.project.name)
    // Playwright can't drive Chromium's native save picker, so exports take the staged path, which ends in a
    // `download` event in every browser. The picker path has unit coverage only.
    await context.addInitScript(() => {
      // Window is a global interface, so its operations live on the window itself.
      delete (window as Window & { showSaveFilePicker?: unknown }).showSaveFilePicker
    })
    await use(context)
  },
})

/**
 * `test` in a German browser. The `locale` option alone is not enough in
 * Chromium: it only reaches pages Playwright is attached to, so the page a
 * navigation leaves reads the host's languages (`en-US` on CI) while its last
 * effects still run, and can mirror or seed English for the page that replaces
 * it. `--accept-lang` makes the browser itself German; Firefox and WebKit ignore
 * the flag. The flag is added to the project's launch options, so its browser
 * executable still applies. Overriding a launch option starts its own worker.
 */
export const deTest = test.extend({
  locale: 'de-DE',
  launchOptions: [
    async ({ launchOptions }, use) =>
      use({ ...launchOptions, args: [...(launchOptions.args ?? []), '--accept-lang=de-DE,de'] }),
    { scope: 'worker' },
  ],
})
