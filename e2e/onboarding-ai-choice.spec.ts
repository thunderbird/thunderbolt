/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { openSidebarOnMobile } from './helpers'
import { expect, test } from './test'

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`AI onboarding at ${viewport.width}px`, () => {
    test.use({ viewport, hasTouch: viewport.width < 768 })
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => {
        if (!localStorage.getItem('thunderbolt-local-settings')) {
          localStorage.setItem(
            'thunderbolt-local-settings',
            JSON.stringify({
              state: { cloudUrl: '', localMode: true, serverHasAuthenticated: false },
              version: 1,
            }),
          )
        }
      })
      await page.goto('/chats/new')
      await page.getByRole('checkbox', { name: /I agree to the/ }).check()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Continue with email', exact: true })).toBeVisible()
      await expect(page.getByRole('textbox', { name: 'Email', exact: true })).toBeFocused()
    })

    test('starts with email and sends approved users a sign-in code', async ({ page }, testInfo) => {
      const wizard = page.getByRole('dialog', { name: 'Onboarding Wizard' })
      const email = wizard.getByRole('textbox', { name: 'Email', exact: true })
      const badge = wizard.getByText('Waitlist', { exact: true })
      await expect(badge).toBeInViewport({ ratio: 1 })
      const submit = wizard.getByRole('button', { name: 'Continue', exact: true })
      const ownAi = wizard.getByRole('button', { name: 'Use my own provider', exact: true })
      await expect(email).toHaveAccessibleDescription('Sign in to use built-in models and sync your chats.')
      await expect(ownAi).toHaveAccessibleDescription('No Thunderbolt account needed')
      await expect(ownAi).toBeInViewport({ ratio: 1 })
      await expect(ownAi).toHaveCSS('background-image', 'none')
      await expect(submit).toBeDisabled()
      await expect(page.getByRole('group', { name: 'AI provider' })).toHaveCount(0)
      await expect(page.getByRole('heading', { name: 'Want to continue without signing up?' })).toHaveCount(0)
      await expect(page.getByText(/By continuing, you agree/)).toHaveCount(0)
      await expect(page.getByText('Use your own AI provider today.', { exact: true })).toHaveCount(0)
      const [input, primary, secondary] = await Promise.all(
        [email, submit, ownAi].map((control) =>
          control.evaluate((element) => {
            const { width, height, top, bottom } = element.getBoundingClientRect()
            return { width, height, top, bottom, radius: getComputedStyle(element).borderRadius }
          }),
        ),
      )
      expect(primary).toMatchObject({ width: input.width, height: input.height, radius: input.radius })
      expect(secondary).toMatchObject({ width: input.width, radius: input.radius })
      expect(secondary.height).toBeGreaterThanOrEqual(primary.height)
      expect(secondary.top).toBeGreaterThan(primary.bottom)
      await expect(page.getByRole('combobox', { name: 'Server', exact: true })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('email-entry.png') })
      if (viewport.width >= 768) {
        const background = await ownAi.evaluate((button) => getComputedStyle(button).backgroundColor)
        await ownAi.hover()
        await expect
          .poll(() => ownAi.evaluate((button) => getComputedStyle(button).backgroundColor))
          .not.toBe(background)
      } else {
        await page.setViewportSize({ width: 320, height: 568 })
        await expect(badge).toBeInViewport({ ratio: 1 })
        await expect(email).toBeInViewport({ ratio: 1 })
        await expect(ownAi).toBeInViewport({ ratio: 1 })
        await page.setViewportSize(viewport)
      }
      await email.fill(`onboarding-${crypto.randomUUID()}@thunderbolt.test`)
      await expect(submit).toBeEnabled()
      await expect(submit).toHaveCSS('background-image', /linear-gradient/)
      await submit.click()
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
      await expect(badge).toHaveCount(0)
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(badge).toBeVisible()
      await expect(page.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
      await page.getByRole('button', { name: 'Back', exact: true }).click()
      await expect(page.getByRole('checkbox', { name: /I agree to the/ })).toBeVisible()
    })

    test('hands email verification directly to sync setup without another onboarding screen', async ({ page }) => {
      await page.getByPlaceholder('Email', { exact: true }).fill(`handoff-${crypto.randomUUID()}@thunderbolt.test`)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
      const trace = await page.evaluateHandle(() => {
        const headings = new Set<string>()
        const sample = () => {
          for (const heading of document.querySelectorAll('[role="dialog"] h2:not(.sr-only)')) {
            headings.add(heading.textContent?.trim() ?? '')
          }
        }
        const observer = new MutationObserver(sample)
        observer.observe(document.body, { subtree: true, childList: true, characterData: true })
        sample()
        return {
          stop: () => {
            observer.disconnect()
            return [...headings]
          },
        }
      })
      await page.locator('input[autocomplete="one-time-code"]').fill('12345678')
      await expect(page.getByRole('heading', { name: 'Set up sync', exact: true })).toBeVisible()
      await expect(page.getByRole('dialog', { name: 'Onboarding Wizard' })).toHaveCount(0)
      expect(await trace.evaluate((probe) => probe.stop())).toEqual(['Check your email', 'Set up sync'])
      await trace.dispose()
      await page.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Connect Google' })).toBeVisible()
    })

    test('hides Skip on email entry and allows skipping AI setup afterward', async ({ page }) => {
      await expect(page.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0)
      await page.getByRole('button', { name: 'Use my own provider', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Add web search', exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'What should we call you?', exact: true })).toBeVisible()
      expect(
        await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.cloudUrl),
      ).toBe('')
      await page.reload()
      await expect(page.getByRole('heading', { name: 'What should we call you?', exact: true })).toBeVisible()
    })

    test('opens the connection setup actions from the empty chat', async ({ page }, testInfo) => {
      await page.getByRole('button', { name: 'Use my own provider' }).click()
      for (const heading of ['Connect your AI', 'Add web search', 'What should we call you?']) {
        await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
        await page.getByRole('button', { name: 'Skip', exact: true }).click()
      }
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'A little continuity' })).toBeVisible()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('dialog', { name: 'Onboarding Wizard' })).toBeHidden()
      const setup = page.getByRole('region', { name: 'Connect your AI' })
      const learnMore = setup.getByRole('button', { name: 'Learn more', exact: true })
      await expect(setup).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('connect-your-ai.png') })
      if (viewport.width >= 768) {
        const signIn = page.getByRole('button', { name: 'Sign in', exact: true })
        await expect(signIn.locator('svg.lucide-cloud-off')).toBeVisible()
      }
      const accountButton = setup.getByRole('button', { name: 'Continue with email Waitlist', exact: true })
      await expect(accountButton.getByText('Waitlist', { exact: true })).toBeVisible()
      await expect(accountButton.locator('svg')).toHaveCount(0)
      const addConnection = setup.getByRole('button', { name: 'Use my own provider', exact: true })
      await expect(addConnection).toHaveCSS('background-image', /linear-gradient/)
      await expect(accountButton).toHaveCSS('background-image', 'none')
      await expect(addConnection).toHaveAccessibleDescription('No Thunderbolt account needed')
      await expect(accountButton).toHaveAccessibleDescription('Sign in with your email to use the built-in models.')
      const accountBounds = (await accountButton.boundingBox())!
      const providerBounds = (await addConnection.boundingBox())!
      expect(providerBounds.width).toBe(accountBounds.width)
      expect(providerBounds.height).toBe(accountBounds.height)
      for (const action of [addConnection, accountButton]) {
        const radius = await action.evaluate((button) => parseFloat(getComputedStyle(button).borderRadius))
        expect(radius).toBeGreaterThanOrEqual(providerBounds.height / 2)
      }
      const helpBounds = (await learnMore.boundingBox())!
      const setupBounds = (await setup.boundingBox())!
      const center = setupBounds.x + setupBounds.width / 2
      for (const { x, width } of [providerBounds, accountBounds]) {
        expect(Math.abs(x + width / 2 - center)).toBeLessThan(1)
      }
      const heading = (await setup.getByRole('heading').boundingBox())!
      expect(helpBounds.x).toBeGreaterThanOrEqual(heading.x + heading.width)
      expect(Math.abs(helpBounds.y + helpBounds.height / 2 - (heading.y + heading.height / 2))).toBeLessThan(1)
      expect(accountBounds.y).toBeGreaterThan(providerBounds.y + providerBounds.height)
      if (viewport.width >= 768) {
        await expect(accountButton).toHaveCSS('border-width', '0px')
        await expect(accountButton).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
        await accountButton.hover()
        await expect(accountButton).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      }
      await accountButton.click()
      const account = page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
      await expect(account.getByRole('textbox', { name: 'Email', exact: true })).toBeVisible()
      await account.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(page).toHaveURL(/\/chats\/new$/)
      await learnMore.click()
      const about = page.getByRole('dialog', { name: 'Connect your AI' })
      await expect(about).toHaveAccessibleDescription(/AI and search providers.*built-in models/)
      const close = about.getByRole('button', { name: 'Close', exact: true })
      const firstParagraph = about.getByRole('paragraph').first()
      await expect(firstParagraph).toHaveCSS('text-align', 'left')
      // The dialog zooms in, so boxes read one after the other during the animation do not share a scale.
      await about.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
      const closeBounds = (await close.boundingBox())!
      const titleBounds = (await about.getByRole('heading').boundingBox())!
      expect(titleBounds.x + titleBounds.width).toBeLessThan(closeBounds.x)
      expect((await firstParagraph.boundingBox())!.y).toBeGreaterThan(closeBounds.y + closeBounds.height)
      await close.click()
      await expect(learnMore).toBeFocused()
      if (viewport.width < 768) {
        await addConnection.click()
        await expect(page.getByRole('dialog').getByText('New Connection', { exact: true }).first()).toBeVisible()
        return
      }
      await page.setViewportSize({ width: 853, height: viewport.height })
      await expect(addConnection).toBeVisible()
      const bounds = await addConnection.boundingBox()
      await addConnection.click()
      await expect(page.getByRole('heading', { name: 'New Connection' })).toBeVisible()
      const aside = page.locator('[data-slot="slide-in-panel"]')
      await expect(aside).toHaveCSS('position', 'absolute')
      expect(await addConnection.boundingBox()).toEqual(bounds)
      await page.setViewportSize(viewport)
      await expect(aside).toHaveCSS('position', 'relative')
      await aside.getByRole('button', { name: 'Close details' }).click()
      await expect(page.getByRole('heading', { name: 'New Connection' })).toBeHidden()
    })

    test('keeps waitlist membership private and lets the user connect their own AI', async ({ page }, testInfo) => {
      const email = `pending-${crypto.randomUUID()}@example.com`
      await page.getByPlaceholder('Email', { exact: true }).fill(email)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible()
      await expect(page.locator('input[autocomplete="one-time-code"]')).toBeVisible()
      await expect(page.getByRole('dialog').getByText('Waitlist', { exact: true })).toHaveCount(0)
      await expect(page.getByText(/You're (already )?on the waitlist/)).toHaveCount(0)
      await expect(page.getByText(/with your next steps/)).toHaveCount(0)
      await expect(page.getByText(email, { exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Use another email', exact: true })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('check-email.png') })
      await page.getByRole('button', { name: 'Use my own provider', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Connect your AI', exact: true })).toBeVisible()
      await expect(page.getByText('How would you like to power your agent?', { exact: true })).toBeVisible()
      expect(
        await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.cloudUrl),
      ).toBe('')
    })

    test('adds a provider with tools enabled from Continue beside Skip', async ({ page }, testInfo) => {
      const url = 'http://localhost:18992/v1'
      await page.route(`${url}/models`, (route) =>
        route.fulfill({
          json: { data: [{ id: 'test-provider-model', name: 'Test provider model' }] },
        }),
      )
      await page.route(`${url}/chat/completions`, (route) =>
        route.fulfill({
          json: {
            id: 'completion-id',
            object: 'chat.completion',
            created: 1,
            model: 'test-provider-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'test successful' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          },
        }),
      )
      await page.getByRole('button', { name: 'Use my own provider', exact: true }).click()
      await page.getByRole('radio', { name: 'Other provider', exact: true }).check()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Add a provider', exact: true })).toBeVisible()
      await expect(page.getByRole('switch', { name: 'Supports tools' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Add Model', exact: true })).toHaveCount(0)
      const next = page.getByRole('button', { name: 'Continue', exact: true })
      const skip = page.getByRole('button', { name: 'Skip', exact: true })
      await expect(next).toBeDisabled()
      const nextBounds = await next.boundingBox()
      const skipBounds = await skip.boundingBox()
      expect(nextBounds!.x).toBeGreaterThan(skipBounds!.x + skipBounds!.width)
      expect(Math.abs(nextBounds!.y - skipBounds!.y)).toBeLessThan(1)
      await page.getByRole('textbox', { name: 'URL', exact: true }).fill(url)
      await page.getByRole('combobox', { name: 'Model', exact: true }).click()
      await page.getByRole('option', { name: 'Test provider model test-provider-model', exact: true }).click()
      await page.getByRole('button', { name: 'Test model', exact: true }).click()
      await expect(next).toBeEnabled()
      await expect(next).toBeInViewport()
      await expect(skip).toBeInViewport()
      await page.screenshot({ path: testInfo.outputPath('add-provider.png') })
      await next.click()
      await expect(page.getByRole('heading', { name: 'Add web search', exact: true })).toBeVisible()
      const saved = await page.evaluate(async () => {
        const storePath = '/src/chats/chat-store.ts'
        const { useChatStore } = (await import(
          /* @vite-ignore */ storePath
        )) as typeof import('../src/chats/chat-store')
        return useChatStore.getState().models.find((model) => model.model === 'test-provider-model')?.toolUsage
      })
      expect(saved).toBe(1)
    })

    test('keeps other providers account-free and offers account sign-in after onboarding', async ({
      page,
    }, testInfo) => {
      await page.getByRole('button', { name: 'Use my own provider', exact: true }).click()
      const choices = page.getByRole('group', { name: 'AI provider' })
      await expect(choices.getByRole('radio', { name: 'Thunderbolt Cloud' })).toHaveCount(0)
      for (const name of ['OpenRouter', 'Tinfoil', 'Otari', 'Other provider']) {
        await expect(choices.getByRole('radio', { name, exact: true })).toBeVisible()
      }
      const heights = await choices
        .locator('label')
        .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().height))
      expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1)
      await page.getByRole('radio', { name: 'OpenRouter', exact: true }).check()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Connect OpenRouter', exact: true })).toBeVisible()
      expect(
        await page.evaluate(() => JSON.parse(localStorage.getItem('thunderbolt-local-settings')!).state.cloudUrl),
      ).toBe('')
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Add web search', exact: true })).toBeVisible()
      const searchChoices = page.getByRole('group', { name: 'Search provider' })
      await expect(searchChoices.getByRole('radio')).toHaveCount(3)
      await expect(searchChoices.locator('[aria-describedby]')).toHaveCount(0)
      await expect(searchChoices.locator('label')).toHaveText(['Exa', 'Brave', 'Tavily'], { useInnerText: true })
      const searchHeights = await searchChoices
        .locator('label')
        .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().height))
      expect(Math.max(...searchHeights) - Math.min(...searchHeights)).toBeLessThan(1)
      await page.screenshot({ path: testInfo.outputPath('search-choices.png') })
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'What should we call you?', exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Skip', exact: true }).click()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'A little continuity' })).toBeVisible()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('dialog', { name: 'Onboarding Wizard' })).toBeHidden()
      await openSidebarOnMobile(page)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Continue with email' })).toBeVisible()
      await expect(page.getByRole('combobox', { name: 'Server', exact: true })).toHaveCount(0)
      const modal = page.getByRole('dialog', { name: 'Connect to Thunderbolt', exact: true })
      if (viewport.width >= 768) {
        expect((await modal.boundingBox())!.height).toBeLessThan(500)
      }
      await page.screenshot({ path: testInfo.outputPath('account-email.png') })
      await page
        .getByRole('textbox', { name: 'Email', exact: true })
        .fill(`compact-${crypto.randomUUID()}@thunderbolt.test`)
      await page.getByRole('button', { name: 'Continue', exact: true }).click()
      await expect(page.getByRole('heading', { name: 'Check your email', exact: true })).toBeVisible()
      if (viewport.width >= 768) {
        expect((await modal.boundingBox())!.height).toBeLessThan(500)
      }
      await page.screenshot({ path: testInfo.outputPath('account-code.png') })
    })
  })
}
