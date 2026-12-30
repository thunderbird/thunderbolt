/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Locator, type Page } from '@playwright/test'

// Matches testSignInOtp in backend/src/auth/otp-constants.ts (NODE_ENV=test only).
export const e2eSignInCode = '12345678'

/**
 * Wait out the 15-second limit between codes for one email, plus 250 ms for the round trip.
 * Playwright disables that limit in its test backends. QA replays keep it.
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

/** The same wizard opens after sign-in and from Preferences. */
export const syncSetupDialog = (page: Page) => page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })

/** Admin tests can dismiss every prompt. Other tests may open the wizard themselves after sign-in. */
export const dismissAutomaticSyncSetup = (page: Page, mode: 'once' | 'always' = 'once') =>
  page.addLocatorHandler(
    syncSetupDialog(page).getByRole('button', { name: 'Close', exact: true }),
    async (close) => {
      try {
        // WebKit can keep waiting for the button to stop moving even after it accepts keyboard input.
        await close.press('Enter', { timeout: 5_000 })
      } catch (error) {
        // A navigation may have dismissed the wizard first.
        if (await close.isVisible()) {
          throw error
        }
      }
    },
    mode === 'once' ? { times: 1 } : undefined,
  )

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
  // A pending sign-in handler could dismiss the next sync dialog the test opens.
  await expect(page.getByTestId('sync-setup-backdrop')).toHaveCount(0)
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

/** Signing out replaces the document. Wait for the app to start again at the signed-out URL. */
export const expectSignedOut = async (page: Page) => {
  await expect(page).toHaveURL(/\/signed-out$/)
  await expect(page.getByRole('heading', { name: 'Signed Out', exact: true })).toBeVisible({ timeout: 30_000 })
}

const logoutLabels = { accountMenu: 'Account menu', logOut: 'Log out', deleteDataFromDevice: 'Delete data from device' }

/** Open the confirmation dialog without signing out. */
export const openLogoutDialog = async (page: Page, labels = logoutLabels) => {
  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: labels.accountMenu, exact: true }).click()
  await page.getByRole('button', { name: labels.logOut, exact: true }).click()
  return page.getByRole('dialog', { name: labels.logOut })
}

/** Sign out through the account menu and wait for the signed-out page. */
export const logoutViaSidebar = async (page: Page, option: 'keep' | 'delete' = 'keep', labels = logoutLabels) => {
  const dialog = await openLogoutDialog(page, labels)
  if (option === 'delete') {
    await dialog.getByText(labels.deleteDataFromDevice, { exact: true }).click()
  }
  await dialog.getByRole('button', { name: labels.logOut, exact: true }).click()
  await expectSignedOut(page)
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
