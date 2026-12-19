/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Locator, type Page } from '@playwright/test'

// Matches testSignInOtp in backend/src/auth/otp-constants.ts (NODE_ENV=test only).
const e2eSignInCode = '12345678'

/**
 * The backend refuses a second code for the same email within `defaultCooldownMs` (15 s, waitlist/routes.ts; 15_250
 * adds a margin); `wait` sleeps out what remains for an address this process already asked. Tests inject `now` and
 * `sleep`.
 */
export const createOtpCooldown = (
  now = Date.now,
  sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
) => {
  const requestTimes = new Map<string, number>()
  return {
    wait: async (email: string) => {
      const lastRequest = requestTimes.get(email)
      const remaining = lastRequest === undefined ? 0 : 15_250 - (now() - lastRequest)
      if (remaining > 0) {
        await sleep(remaining)
      }
    },
    // Stamped after the response, so it is never earlier than the server's own cooldown timestamp.
    requested: (email: string) => requestTimes.set(email, now()),
  }
}

const otpCooldown = createOtpCooldown()

/** Non-sync scenarios defer encryption setup; sync scenarios complete the automatically offered wizard. */
export const dismissAutomaticSyncSetup = async (page: Page) => {
  await page.addLocatorHandler(
    page
      .getByRole('dialog', { name: 'Set up encrypted sync', exact: true })
      .getByRole('button', { name: 'Close', exact: true }),
    async (close) => {
      await close.click()
    },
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

/** The Settings modal's screen-reader description, present at every width (unlike its close button). */
const settingsDescription = 'Your preferences and the resources agents use.'

/** The Settings modal, rendered over the page it was opened from. */
export const settingsDialog = (page: Page) => page.getByRole('dialog', { name: 'Settings', exact: true })

/**
 * Any open dialog except the Settings modal: a Settings page opens its own (the sync wizard, a
 * phone-width detail panel) over it, and the modal stays open once that one closes.
 */
export const dialogOverSettings = (page: Page) =>
  page.getByRole('dialog').filter({ hasNot: page.getByText(settingsDescription, { exact: true }) })

/**
 * Whether the URL is a Settings one, i.e. the modal is (or is about to be) open. Read from the URL
 * rather than the dialog: a dialog opened over Settings, or one still closing, hides it from role queries.
 */
const isSettingsUrl = (page: Page) => /^\/settings(\/|$)/.test(new URL(page.url()).pathname)

/**
 * Close the Settings modal, back to the page underneath. A phone-width section page has no close
 * button (its back button returns to the list), so Escape closes it there.
 */
export const closeSettings = async (page: Page) => {
  const dialog = settingsDialog(page)
  const closeButton = dialog.getByRole('button', { name: 'Close settings', exact: true })
  if (await closeButton.isVisible()) {
    await closeButton.click()
  } else {
    await page.keyboard.press('Escape')
  }
  await expect(dialog).toBeHidden()
}

/**
 * Open the sidebar footer's account menu and return it. The Settings modal covers the sidebar, so
 * an open one is closed first; at phone width the drawer is opened.
 */
export const openAccountMenu = async (page: Page) => {
  if (isSettingsUrl(page)) {
    await closeSettings(page)
  }
  await openSidebarOnMobile(page)
  await page.getByRole('button', { name: 'Account menu', exact: true }).click()
  const menu = page.getByRole('dialog', { name: 'Account menu', exact: true })
  await expect(menu).toBeVisible()
  return menu
}

/**
 * A configuration link in the sidebar footer, above the account button (Settings, Admin console),
 * with the sidebar open on a phone and any open Settings modal closed first.
 */
export const sidebarFooterLink = async (page: Page, name: 'Settings' | 'Admin console') => {
  if (isSettingsUrl(page)) {
    await closeSettings(page)
  }
  await openSidebarOnMobile(page)
  return page.locator('[data-sidebar="footer"]').getByRole('button', { name, exact: true })
}

export type SettingsSectionName = 'Preferences' | 'Devices' | 'Models' | 'Connections' | 'Memory' | 'Search' | 'Voice'

/**
 * A section button in the Settings modal's navigation. Preferences can carry an sr-only
 * "Action needed" after its label when the recovery phrase needs attention.
 */
export const settingsSectionButton = (page: Page, section: SettingsSectionName) =>
  settingsDialog(page)
    .getByRole('navigation', { name: 'Settings sections' })
    .getByRole('button', { name: new RegExp(`^${section}( Action needed)?$`) })

/**
 * Open Settings in-app from the sidebar's Settings link (or use the open modal), then `section` if given.
 * In-app on purpose: a page load empties a WebKit private context's in-memory database.
 */
export const openSettings = async (page: Page, section?: SettingsSectionName) => {
  const dialog = settingsDialog(page)
  if (!isSettingsUrl(page)) {
    await (await sidebarFooterLink(page, 'Settings')).click()
    await expect(dialog).toBeVisible()
  }
  if (!section) {
    return dialog
  }
  // At phone width a section page hides the list; its back button returns to it.
  await expect(dialog).toBeVisible()
  const allSettings = dialog.getByRole('button', { name: 'All settings', exact: true })
  if (await allSettings.isVisible()) {
    await allSettings.click()
  }
  await settingsSectionButton(page, section).click()
  return dialog
}

/**
 * Open the account menu, click "Log out", confirm in the modal, and wait
 * for the signed-out landing page to appear.
 *
 * Expects the caller to have already authenticated (e.g. via loginViaOidc / loginViaSaml).
 */
export const logoutViaSidebar = async (page: Page, option: 'keep' | 'delete' = 'keep') => {
  const menu = await openAccountMenu(page)
  await menu.getByText('Log out', { exact: true }).click()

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
