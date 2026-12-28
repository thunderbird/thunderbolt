/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Locator, type Page } from '@playwright/test'

// Matches testSignInOtp in backend/src/auth/otp-constants.ts (NODE_ENV=test only).
export const e2eSignInCode = '12345678'

/**
 * The backend refuses a second code for the same email within `defaultCooldownMs` (15 s, waitlist/routes.ts; 15_250
 * adds a margin); `wait` sleeps out what remains for an address this process already asked. `playwright.config.ts` turns
 * the cooldown off with `TEST_OTP_COOLDOWN_MS`, and the QA replays keep it. Tests inject `now` and `sleep`.
 */
export const createOtpCooldown = (
  now = Date.now,
  sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  cooldownMs = Number(process.env.TEST_OTP_COOLDOWN_MS ?? 15_250),
) => {
  const requestTimes = new Map<string, number>()
  return {
    wait: async (email: string) => {
      const lastRequest = requestTimes.get(email)
      const remaining = lastRequest === undefined ? 0 : cooldownMs - (now() - lastRequest)
      if (remaining > 0) {
        await sleep(remaining)
      }
    },
    // Stamped after the response, so it is never earlier than the server's own cooldown timestamp.
    requested: (email: string) => requestTimes.set(email, now()),
  }
}

const otpCooldown = createOtpCooldown()

/**
 * For a locator handler: click the overlay, but give up after 5 s. A page load can remove it before the click lands,
 * and a click without a limit would wait until the interrupted step times out.
 */
export const clickIfStillThere = (target: Locator) => target.click({ timeout: 5_000 }).catch(() => undefined)

/** Non-sync scenarios defer encryption setup; sync scenarios complete the automatically offered wizard. */
export const dismissAutomaticSyncSetup = async (page: Page) => {
  await page.addLocatorHandler(
    page
      .getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
      .getByRole('button', { name: 'Close', exact: true }),
    clickIfStillThere,
    { times: 1 },
  )
}

/**
 * Signs in up to the code and awaits nothing after it, so it works with onboarding on. Signing in again with the same
 * address first waits out the backend's cooldown. Returns the address.
 */
export const enterEmailCode = async (page: Page, email = `e2e-${crypto.randomUUID()}@thunderbolt.test`) => {
  await dismissAutomaticSyncSetup(page)
  await page.goto('/sign-in')
  await otpCooldown.wait(email)
  await page.getByPlaceholder('Email', { exact: true }).fill(email)
  const codeRequested = page.waitForResponse((response) => new URL(response.url()).pathname === '/v1/waitlist/join')
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await codeRequested
  otpCooldown.requested(email)
  await page.locator('input[autocomplete="one-time-code"]').fill(e2eSignInCode)
  return email
}

/**
 * Request an email code through the entry page, complete verification, and
 * wait for the authenticated chat UI (onboarding is disabled in the e2e config).
 * Pass the email a previous call returned to sign a second browser context into the same account.
 */
export const loginViaEmailCode = async (page: Page, email?: string) => {
  const signedIn = await enterEmailCode(page, email)
  await expect(page.locator('textarea')).toBeVisible({ timeout: 30_000 })
  return signedIn
}

/**
 * Navigate to the app root, let the SSO flow complete naturally through
 * the mock identity provider, and wait for the authenticated chat UI to render.
 *
 * Onboarding is disabled via VITE_SKIP_ONBOARDING env var in playwright.config.ts.
 */

/**
 * OIDC flow: / -> AuthGate -> /sso-redirect -> POST /v1/sso/discover (one connection) -> POST sign-in/sso -> mock IdP /authorize
 * (auto-approves) -> backend callback -> token exchange -> session -> app
 */
export const loginViaOidc = async (page: Page) => {
  await page.goto('/')
  const textarea = page.locator('textarea')
  await expect(textarea).toBeVisible({ timeout: 30_000 })
}

/**
 * SAML flow: / -> AuthGate -> /sso-redirect -> POST /v1/sso/discover (one connection) -> POST sign-in/sso -> mock IdP /saml/sso
 * (auto-generates SAMLResponse) -> POST to ACS -> session -> app
 */
export const loginViaSaml = async (page: Page) => {
  await page.goto('/')
  const textarea = page.locator('textarea')
  await expect(textarea).toBeVisible({ timeout: 30_000 })
}

/**
 * Both the full-screen mobile dialog and the desktop card center the email field in the viewport.
 * Wait for the opening animation and the mobile breakpoint to settle after a resize.
 */
export const expectCenteredAccountDialog = async (dialog: Locator, width: number) => {
  await expect.poll(async () => (await dialog.boundingBox())?.width).toBe(width < 768 ? width : 512)
  const field = dialog.getByRole('textbox', { name: 'Email', exact: true })
  await expect
    .poll(async () =>
      field.evaluate((element) => {
        const rect = element.getBoundingClientRect()
        return Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2)
      }),
    )
    .toBeLessThan(1)
}

/** Open the chat sidebar when the mobile drawer is closed; desktop already renders it. */
export const openSidebarOnMobile = async (page: Page) => {
  if ((page.viewportSize()?.width ?? 768) >= 768) {
    return
  }
  const openDrawer = page.locator('[data-slot="sidebar"][data-mobile="true"][data-open]')
  if (await openDrawer.count()) {
    return
  }
  await page.locator('[data-slot="create-item-layout"] header').first().getByRole('button').first().click()
  await expect(openDrawer).toBeVisible()
}

/**
 * Open the account menu, click "Log out", confirm in the modal, and wait
 * for the signed-out landing page to appear.
 *
 * Expects the caller to have already authenticated (e.g. via loginViaOidc / loginViaSaml).
 */
export const logoutViaSidebar = async (page: Page, option: 'keep' | 'delete' = 'keep') => {
  await openSidebarOnMobile(page)
  const accountTrigger = page.locator('[data-sidebar="footer"]').getByRole('button').first()
  await accountTrigger.click()
  await page.getByText('Log out', { exact: true }).click()

  // Pick the data option if "delete" is requested (default is "keep")
  if (option === 'delete') {
    await page.getByText('Delete data from device').click()
  }

  // Confirm logout
  await page.getByRole('button', { name: 'Log out' }).click()

  // Should land on the signed-out page
  await expect(page.getByRole('heading', { name: 'Signed Out' })).toBeVisible({ timeout: 10_000 })
}

/**
 * Browser-raised page errors that no app code threw:
 * - ResizeObserver defers notifications when a callback changes layout; nothing is lost.
 * - WebKit reports a failed or navigation-cancelled cross-origin fetch as a pageerror
 *   even when the app catches it.
 */
const isBrowserNoise = (message: string) =>
  message.startsWith('ResizeObserver loop') || message.endsWith('due to access control checks.')

/**
 * WebKit rejects the outgoing document's in-flight `import()`s when a navigation replaces it, and an unguarded
 * `React.lazy` reports that as uncaught. Only ignored mid-navigation, so a chunk that really fails still counts.
 */
const isNavigationAbortedImport = (message: string, isNavigating: boolean) =>
  isNavigating && message === 'Importing a module script failed.'

/**
 * Collect uncaught JS errors, filtering Tauri-specific and browser-raised noise.
 */
export const collectPageErrors = (page: Page): string[] => {
  const errors: string[] = []
  let isNavigating = false
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      isNavigating = true
    }
  })
  page.on('requestfailed', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      isNavigating = false
    }
  })
  page.on('domcontentloaded', () => {
    isNavigating = false
  })
  page.on('pageerror', (error) => {
    if (
      !error.message.includes('__TAURI__') &&
      !error.message.includes('tauri') &&
      !error.message.includes('window.__TAURI_INTERNALS__') &&
      !error.message.includes('convertFileSrc') &&
      !isBrowserNoise(error.message) &&
      !isNavigationAbortedImport(error.message, isNavigating)
    ) {
      errors.push(error.message)
    }
  })
  return errors
}

/** Send a message through the app's chat composer. */
export const sendChatPrompt = async (page: Page, prompt: string) => {
  await page.locator('textarea').fill(prompt)
  await page.getByRole('button', { name: 'Send message' }).click()
}
