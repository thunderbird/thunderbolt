/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { expect, type Page } from '@playwright/test'
import type { CreateOrgSkillBody, OrgSkill } from '../shared/org-skills'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { adminTest as test, type AdminApiRequest } from './admin/helpers'
import { fakeProviderReply, orgSkillMarker, orgSkillReply } from './fake-provider'

/** A skill that only this test uses: the org is shared by every worker. The marker sits in the instruction only. */
const uniqueSkill = (): CreateOrgSkillBody => {
  const id = crypto.randomUUID().slice(0, 8)
  return {
    name: `e2e-org-${id}`,
    label: `E2E Org ${id}`,
    description: 'Drafts notes for the e2e suite.',
    instruction: `Reply with the org skill marker: ${orgSkillMarker}`,
  }
}

/** Remove the org skills a test created, so the shared org keeps none of them. */
const removeSkills = async (adminApi: AdminApiRequest, names: string[]) => {
  const { items } = await adminApi.request<{ items: OrgSkill[] }>('GET', 'admin/org-skills')
  for (const skill of items.filter(({ name }) => names.includes(name))) {
    await adminApi.request('DELETE', `admin/org-skills/${skill.id}`)
  }
}

/** Open a new chat with the built-in agent on the default model. */
const openChat = async (page: Page) => {
  await page.goto('/chats/new')
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
}

/** Send `text` with the Send button: at phone width, Enter adds a newline. */
const send = async (page: Page, text: string) => {
  await page.locator('textarea').fill(text)
  await page.getByRole('button', { name: 'Send message' }).click()
}

/** Type `/query` into an empty composer, so the slash menu opens on it. */
const openSlashMenu = async (page: Page, query: string) => {
  const composer = page.locator('textarea')
  await composer.fill('')
  await composer.pressSequentially(`/${query}`)
  return page.getByRole('listbox', { name: 'Slash commands' })
}

test('an admin adds a skill and a member chat with the built-in agent uses it', async ({
  page,
  adminApi,
  memberPage,
}) => {
  // The two streamed replies can take 30 seconds each, on top of setup and sign-in.
  test.slow()
  const skill = uniqueSkill()
  try {
    await page.goto('/admin/thunderbolt/skills')
    await expect(page.getByRole('heading', { name: 'Skills', level: 1 })).toBeVisible()
    // An empty list replaces the New Skill button with Create your first skill.
    await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0)
    await page.getByRole('button', { name: /^(New Skill|Create your first skill)$/ }).click()
    await page.getByRole('textbox', { name: 'Name' }).fill(skill.label)
    await expect(page.getByRole('textbox', { name: 'Slug' })).toHaveValue(skill.name)
    await page.getByPlaceholder('When to use this skill…').fill(skill.description)
    await page.getByRole('textbox', { name: 'Instructions' }).fill(skill.instruction)
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByRole('button', { name: `Open ${skill.label}`, exact: true })).toBeVisible()

    const member = await memberPage()
    await openChat(member.page)
    const slash = await openSlashMenu(member.page, skill.name)
    const option = slash.getByRole('option', { name: new RegExp(skill.label) })
    await expect(option).toBeVisible()
    await expect(option).toContainText('Organization')
    await member.page.keyboard.press('Escape')

    // Without the slash token the instruction stays out of the request.
    await send(member.page, 'Please greet me briefly.')
    await expect(member.page.getByText(fakeProviderReply, { exact: true })).toBeVisible({ timeout: 30_000 })

    await send(member.page, `/${skill.name} draft the notes`)
    await expect(member.page.getByText(orgSkillReply, { exact: true })).toBeVisible({ timeout: 30_000 })
  } finally {
    await removeSkills(adminApi, [skill.name])
  }
})

test(
  "a skill an admin turns off leaves the member's list and slash menu on the next fetch",
  { tag: '@narrow' },
  async ({ page, adminApi, memberPage }) => {
    const [first, second] = [uniqueSkill(), uniqueSkill()]
    try {
      for (const skill of [first, second]) {
        await adminApi.request('POST', 'admin/org-skills', skill)
      }

      const member = await memberPage()
      await member.page.goto('/settings/skills')
      await expect(member.page.getByRole('heading', { name: 'Organization', exact: true })).toBeVisible()
      for (const skill of [first, second]) {
        await expect(member.page.getByRole('button', { name: `Open ${skill.label}`, exact: true })).toBeVisible()
      }

      await page.goto('/admin/thunderbolt/skills')
      const patched = page.waitForResponse(
        (response) => response.request().method() === 'PATCH' && response.url().includes('/admin/org-skills/'),
      )
      await page.getByRole('switch', { name: `Disable ${first.label}` }).click()
      expect((await patched).ok()).toBe(true)

      // The table keeps the old rows across a reload, so wait for the fetch that replaces them.
      const fetched = member.page.waitForResponse(
        (response) => response.request().method() === 'GET' && response.url().endsWith('/v1/org/resources'),
      )
      await member.page.reload()
      expect((await fetched).ok()).toBe(true)
      await expect(member.page.getByRole('button', { name: `Open ${second.label}`, exact: true })).toBeVisible()
      await expect(member.page.getByRole('button', { name: `Open ${first.label}`, exact: true })).toHaveCount(0)

      await openChat(member.page)
      const slash = await openSlashMenu(member.page, 'e2e-org-')
      await expect(slash.getByRole('option', { name: new RegExp(second.label) })).toBeVisible()
      await expect(slash.getByRole('option', { name: new RegExp(first.label) })).toHaveCount(0)
    } finally {
      await removeSkills(adminApi, [first.name, second.name])
    }
  },
)
