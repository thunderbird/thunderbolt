/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { defaultModelOpus55 } from '../shared/defaults/models'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, loginViaEmailCode } from './helpers'
import { expect, test, type Page } from './test'
import type { Locator } from '@playwright/test'

const longTitle = (label: string) =>
  `${label} ${crypto.randomUUID().slice(0, 8)} with a title long enough to run past the sidebar edge`

/** How far the title's right edge reaches past the ⋯ button's left edge; positive means it runs underneath. */
const titleOverlap = async (title: Locator, more: Locator) => {
  const [titleBox, moreBox] = await Promise.all([title.boundingBox(), more.boundingBox()])
  if (!titleBox || !moreBox) {
    throw new Error('The title or its ⋯ button is not rendered')
  }
  return titleBox.x + titleBox.width - moreBox.x
}

/** The ⋯ button's opacity as painted: a project row fades the wrapper around it, a chat row fades the button. */
const paintedOpacity = (more: Locator) =>
  more.evaluate((element) => {
    const opacities: number[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      opacities.push(Number(getComputedStyle(node).opacity))
    }
    return opacities.reduce((product, opacity) => product * opacity, 1)
  })

/** Parks the pointer over the chat area, away from every sidebar row. */
const parkPointer = async (page: Page) => {
  const viewport = page.viewportSize()
  if (!viewport) {
    throw new Error('The page has no viewport')
  }
  await page.mouse.move(viewport.width - 10, viewport.height / 2)
}

/**
 * Checks a sidebar row whose controls sit over the row's right edge: at rest the title uses the full width, and
 * whenever the leftmost control (the ⋯, or a project's new-chat button) shows (hover, keyboard focus, open menu) the
 * title truncates before it. An open menu marks the rest of the page `aria-hidden`, so `rowButton` and the control
 * lookups must match hidden elements.
 */
const expectTitleMakesRoomForMore = async (
  page: Page,
  rowButton: Locator,
  titleText: string,
  leftmostControlName = 'More',
) => {
  const row = rowButton.locator('..')
  const title = rowButton.getByText(titleText, { exact: true })
  const leftmostControl = row.getByRole('button', { name: leftmostControlName, exact: true, includeHidden: true })
  const moreMenu = row.getByRole('button', { name: 'More', exact: true, includeHidden: true })

  await parkPointer(page)
  await expect.poll(() => paintedOpacity(leftmostControl)).toBe(0)
  await expect.poll(() => title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true)
  await expect.poll(() => titleOverlap(title, leftmostControl)).toBeGreaterThan(0)

  await rowButton.hover()
  await expect.poll(() => paintedOpacity(leftmostControl)).toBe(1)
  await expect.poll(() => titleOverlap(title, leftmostControl)).toBeLessThanOrEqual(0)

  await parkPointer(page)
  await expect.poll(() => titleOverlap(title, leftmostControl)).toBeGreaterThan(0)

  await rowButton.focus()
  await expect.poll(() => paintedOpacity(leftmostControl)).toBe(1)
  await expect.poll(() => titleOverlap(title, leftmostControl)).toBeLessThanOrEqual(0)

  // Opened from the keyboard, focus moves into the menu and the pointer stays away, so only the open state holds the room.
  await moreMenu.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menu')).toBeVisible()
  await expect.poll(() => titleOverlap(title, leftmostControl)).toBeLessThanOrEqual(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toBeHidden()
}

test.describe('sidebar row titles', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 1280) < 768, 'The ⋯ button is desktop-only')

  test('a chat title fills the row until its ⋯ button shows', async ({ page }) => {
    const errors = collectPageErrors(page)
    const title = longTitle('Chat')
    await loginViaEmailCode(page)
    await page.getByTestId('model-selector-trigger').click()
    await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
    await page.keyboard.press('Escape')
    const prompt = `Sidebartitle${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
    await page.locator('textarea').fill(prompt)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
    await expect(page.getByRole('button', { name: 'Stop generating', exact: true })).toHaveCount(0)

    await page.getByRole('button', { name: prompt, exact: true }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
    const rename = page.getByRole('dialog', { name: 'Rename chat', exact: true })
    await rename.getByRole('textbox', { name: 'Chat name', exact: true }).fill(title)
    await rename.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(rename).toBeHidden()

    await expectTitleMakesRoomForMore(
      page,
      page.getByRole('button', { name: title, exact: true, includeHidden: true }),
      title,
    )
    expect(errors).toEqual([])
  })

  test('a project name fills the row until its ⋯ button shows', async ({ page }) => {
    const errors = collectPageErrors(page)
    const name = longTitle('Project')
    await loginViaEmailCode(page)

    await page.getByRole('button', { name: 'Project options', exact: true }).click()
    await page.getByRole('menuitem', { name: 'New project', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'Create project', exact: true })
    await create.getByRole('textbox', { name: 'Name', exact: true }).fill(name)
    await create.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(create).toBeHidden()

    const projects = page.locator('#sidebar-projects')
    const projectRow = projects.getByRole('button', { name, exact: true, includeHidden: true })
    await expectTitleMakesRoomForMore(page, projectRow, name, `New chat in ${name}`)

    await projectRow.hover()
    await projects.getByRole('button', { name: `New chat in ${name}`, exact: true }).click()
    await expect(page).toHaveURL(/\/chats\/new\?projectId=/)
    expect(errors).toEqual([])
  })
})
