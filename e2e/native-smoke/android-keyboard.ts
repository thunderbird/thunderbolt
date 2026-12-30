/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { execFileSync } from 'node:child_process'
import { chromium, expect, type Locator, request } from '@playwright/test'
import { z } from 'zod'

// Start on an empty new chat in a signed-in debug build. See mobile-setup.md.
const title = process.argv[2]
if (!title) {
  throw new Error('Pass the title of an existing chat visible in Recents')
}

const endpoint = process.env.CDP_URL ?? 'http://127.0.0.1:9222'

/** Android input and WindowManager use screen pixels. The WebView can start below the status bar. */
const webViewOrigin = async () => {
  const client = await request.newContext({ baseURL: endpoint })
  try {
    const response = await client.get('/json/list')
    const targets = z.array(z.object({ type: z.string(), description: z.string() })).parse(await response.json())
    const bounds = z.object({ visible: z.boolean(), screenX: z.number(), screenY: z.number() })
    for (const target of targets) {
      if (target.type === 'page' && target.description) {
        const view = bounds.parse(JSON.parse(target.description))
        if (view.visible) {
          return view
        }
      }
    }
    throw new Error('Bring the Thunderbolt WebView to the foreground')
  } finally {
    await client.dispose()
  }
}

const origin = await webViewOrigin()

/** Use Android input so the real IME opens, even when CDP has the field focused. */
const touch = async (locator: Locator, hold = false) => {
  await expect(locator).toBeInViewport({ ratio: 0.99 })
  await locator.click({ trial: true })
  const [x, y] = await locator.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return [x + width / 2, y + height / 2].map((value) => Math.round(value * devicePixelRatio))
  })
  const point = [String(origin.screenX + x), String(origin.screenY + y)]
  execFileSync('adb', ['shell', 'input', ...(hold ? ['swipe', ...point, ...point, '700'] : ['tap', ...point])])
}

/** WebView visibility alone misses controls underneath the separate keyboard window. */
const keyboardTop = () => {
  const windows = execFileSync('adb', ['shell', "dumpsys window displays | grep 'type=ime frame='"], {
    encoding: 'utf8',
  })
  const frame = windows.match(/type=ime frame=\[\d+,(\d+)\].*? visible=true/)
  return frame ? Number(frame[1]) : 0
}

/** Compare physical screen pixels after both the keyboard and the page have settled. */
const aboveKeyboard = async (...controls: Locator[]) => {
  await expect.poll(keyboardTop).toBeGreaterThan(0)
  for (const control of controls) {
    await expect(control).toBeInViewport({ ratio: 0.99 })
    await expect
      .poll(
        async () => {
          const bottom = await control.evaluate((element) =>
            Math.round(element.getBoundingClientRect().bottom * devicePixelRatio),
          )
          return origin.screenY + bottom - keyboardTop()
        },
        { message: `${control} extends under the keyboard` },
      )
      .toBeLessThanOrEqual(0)
  }
}

const browser = await chromium.connectOverCDP(endpoint, { noDefaults: true })
try {
  const pages = browser.contexts()[0].pages()
  const visible = await Promise.all(pages.map((page) => page.evaluate(() => !document.hidden)))
  const page = pages[visible.indexOf(true)]
  if (!page) {
    throw new Error('Bring the Thunderbolt WebView to the foreground')
  }
  const composer = page.getByPlaceholder('Ask me anything…')
  await expect(composer).toHaveValue('')
  await expect.poll(keyboardTop).toBe(0)
  const height = await page.evaluate(() => innerHeight)
  await touch(composer)
  await expect.poll(keyboardTop).toBeGreaterThan(0)
  await composer.fill('/')
  await aboveKeyboard(
    page.getByRole('listbox', { name: 'Slash commands' }),
    page.locator('form').filter({ has: composer }),
    page.getByRole('button', { name: 'Send message', exact: true }),
  )
  await composer.fill('')
  execFileSync('adb', ['shell', 'input', 'keyevent', 'KEYCODE_BACK'])
  await expect.poll(keyboardTop).toBe(0)
  await expect.poll(() => page.evaluate(() => innerHeight)).toBe(height)

  await touch(page.getByRole('button', { name: 'Toggle Sidebar' }))
  await touch(page.getByRole('button', { name: title, exact: true }), true)
  await touch(page.getByRole('button', { name: 'Rename', exact: true }))
  const dialog = page.getByRole('dialog', { name: 'Rename chat' })
  const name = dialog.getByRole('textbox', { name: 'Chat name' })
  await expect(name).toBeFocused()
  await touch(name)
  await expect.poll(keyboardTop).toBeGreaterThan(0)
  // Send the last key through Android to check that the WebView still receives keyboard input.
  await name.fill('Keyboard')
  execFileSync('adb', ['shell', 'input', 'keyevent', 'KEYCODE_1'])
  await expect(name).toHaveValue('Keyboard1')
  const cancel = dialog.getByRole('button', { name: 'Cancel' })
  await aboveKeyboard(name, dialog.getByRole('button', { name: 'Save' }), cancel)
  await touch(cancel)
  await expect(dialog).toBeHidden()
  await expect(page.getByRole('button', { name: title, exact: true })).toBeVisible()
} finally {
  await browser.close()
}
