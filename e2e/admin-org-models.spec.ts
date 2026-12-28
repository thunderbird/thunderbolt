/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { type BrowserContext, expect, type Page } from '@playwright/test'
import type { OrgProviderConnection } from '../shared/org-connections'
import type { OrgModel } from '../shared/org-models'
import {
  adminApiBaseUrl,
  adminAppUrl,
  adminTest as test,
  type AdminApiRequest,
  isTooShortToHold,
  mayGoUnread,
  recordTraffic,
  signInByEmailCode,
  uniqueEmail,
  uniqueName,
} from './admin/helpers'
import { e2eOrgModelKey, fakeOpenAiModelId, fakeProviderReply } from './fake-provider'

const fakeProviderPort = process.env.FAKE_PROVIDER_PORT ?? '9878'

/** The fake's org routes, which answer only with {@link e2eOrgModelKey}. */
const orgProviderUrl = `http://localhost:${fakeProviderPort}/org/v1`

const pathOf = (url: string) => new URL(url).pathname

/** Every row of every table in the member's local database, as text. */
const scanLocalDatabase = (page: Page) =>
  page.evaluate(async () => {
    const databasePath = '/src/db/database.ts'
    const { getDb } = (await import(/* @vite-ignore */ databasePath)) as typeof import('../src/db/database')
    const db = getDb()
    const tables = await db.all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    const rows: string[] = []
    for (const { name: table } of tables) {
      rows.push(JSON.stringify(await db.all(`SELECT * FROM "${table.replace(/"/g, '""')}"`)))
    }
    return rows.join('\n')
  })

/** Send `text` with the Send button: at phone width, Enter adds a newline. */
const send = async (page: Page, text: string) => {
  await page.locator('textarea').fill(text)
  await page.getByRole('button', { name: 'Send message' }).click()
}

/** Whether a request's headers name `rowId` as the model row, which the backend resolves before the body's model. */
const namesRow = (headers: Record<string, string>, rowId: string) => headers['x-inference-model-id'] === rowId

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Remove what a test made in the shared org. Gone already (a 404) is fine; any other failure fails the test. */
const removeQuietly = async (adminApi: AdminApiRequest, path: string) => {
  try {
    await adminApi.request('DELETE', path)
  } catch (error) {
    if (!String(error).includes('answered 404')) {
      throw error
    }
  }
}

test('an admin adds a model, a member chats with it, and turning it off fails the next message', async ({
  page,
  adminApi,
  request,
  browser,
  viewport,
}) => {
  // Two sign-ins, the admin's add and edit, and two chat turns.
  test.slow()
  // The fake really needs the org key, so a reply below proves the backend added it.
  expect((await request.get(`${orgProviderUrl}/models`)).status()).toBe(401)
  const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
    provider: 'custom',
    name: uniqueName('Org provider'),
    url: orgProviderUrl,
    apiKey: e2eOrgModelKey,
  })
  const made: { modelId?: string; context?: BrowserContext } = {}
  const run = async () => {
    // The admin adds the provider's model from its catalog, read on the server with the stored key.
    await page.goto('/admin/thunderbolt/models')
    await expect(page.getByRole('heading', { name: 'Models', level: 1 })).toBeVisible()
    await page
      .getByRole('button', { name: /^(New Model|Add Model)$/ })
      .first()
      .click()
    await page.getByRole('combobox', { name: 'Connection' }).click()
    await page.getByRole('option', { name: connection.name }).click()
    const created = page.waitForResponse(
      (response) => pathOf(response.url()) === '/v1/admin/org-models' && response.request().method() === 'POST',
    )
    await page.getByRole('combobox', { name: 'Models', exact: true }).click()
    await page.getByRole('option', { name: /Fake Model/ }).click()
    await page.keyboard.press('Escape')
    await page.getByLabel('Input price').fill('1.25')
    await page.getByLabel('Output price').fill('5')
    await page.getByRole('button', { name: 'Add models', exact: true }).click()
    const [model] = ((await (await created).json()) as { items: OrgModel[] }).items
    made.modelId = model.id
    expect(model).toMatchObject({
      model: fakeOpenAiModelId,
      providerConnectionId: connection.id,
      prices: { input: 1.25, output: 5 },
    })

    // Every project shares the org, so the model gets a name of its own; the rename covers the edit form.
    // A removed model added back keeps its older name, so the row is opened by the name it came back with.
    const modelName = uniqueName('Team model')
    await page
      .getByRole('button', { name: `Open ${model.name}` })
      .filter({ hasText: connection.name })
      .click()
    await page.getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Edit' }).click()
    await page.getByLabel('Name', { exact: true }).fill(modelName)
    await page.getByLabel('Input price').fill('2.5')
    const updated = page.waitForResponse(
      (response) =>
        pathOf(response.url()) === `/v1/admin/org-models/${model.id}` && response.request().method() === 'PATCH',
    )
    await page.getByRole('button', { name: 'Save' }).click()
    expect(((await (await updated).json()) as OrgModel).prices).toMatchObject({ input: 2.5, output: 5 })
    await expect(page.getByRole('heading', { name: modelName })).toBeVisible()
    await page.getByRole('button', { name: 'Test model' }).click()
    await expect(page.getByText('Test successful!')).toBeVisible()

    // A fresh member, recorded from its first request.
    const context = await browser.newContext({
      baseURL: adminAppUrl,
      viewport,
      storageState: { cookies: [], origins: [] },
    })
    made.context = context
    const member = await context.newPage()
    const traffic = recordTraffic(member)
    await signInByEmailCode(member, uniqueEmail())

    // Preferences → Models lists it as a plain model, with no Organization label. A full navigation abandons a
    // body still being read, so every one is read first.
    await traffic.settled()
    await member.goto('/settings/models')
    const row = member.getByRole('button', { name: `Open ${modelName}`, exact: true })
    await expect(row).toBeVisible()
    await expect(row.getByText('Organization')).toHaveCount(0)

    // The picker lists it like any other model, and the reply comes from the org's provider.
    await traffic.settled()
    await member.goto('/chats/new')
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByRole('button', { name: new RegExp(`^${escapeRegExp(modelName)}`) })).toBeVisible()
    await expect(member.getByText('Organization', { exact: true })).toHaveCount(0)
    await member.getByRole('button', { name: new RegExp(`^${escapeRegExp(modelName)}`) }).click()
    await member.keyboard.press('Escape')
    await send(member, 'Hello')
    await expect(member.getByText(fakeProviderReply)).toBeVisible()

    const isChat = (url: string) => pathOf(url) === '/v1/chat/completions'
    // The chat's request ends once its stream does, which can be just after the reply shows.
    await expect
      .poll(async () =>
        (await traffic.requests()).some(
          ({ url, body, headers }) =>
            isChat(url) && body.includes(`"model":"${fakeOpenAiModelId}"`) && namesRow(headers, model.id),
        ),
      )
      .toBe(true)
    await traffic.settled()
    const requests = await traffic.requests()
    const responses = await traffic.responses()
    // Nothing went unread, so the scans below see every header and body.
    expect(requests.filter(({ unread }) => unread)).toEqual([])
    expect(
      responses.filter(
        (response) => response.unread && !mayGoUnread(response.url) && !isTooShortToHold(response, [e2eOrgModelKey]),
      ),
    ).toEqual([])
    // The reply was read.
    const chats = responses.filter(({ url }) => isChat(url))
    expect(chats.some(({ body }) => body.includes(fakeProviderReply.split(' ')[0]))).toBe(true)
    // The model reached the member through /config, and the org resources carry no model or connection secret.
    const configs = responses.filter(({ url }) => pathOf(url) === '/v1/config')
    expect(configs.some(({ body }) => body.includes(modelName))).toBe(true)
    for (const { body } of configs) {
      expect(body).not.toContain(e2eOrgModelKey)
      expect(body).not.toContain(orgProviderUrl)
    }
    const resources = responses.filter(({ url }) => pathOf(url) === '/v1/org/resources')
    for (const { body } of resources) {
      expect(body).not.toContain(e2eOrgModelKey)
      expect(body).not.toContain(orgProviderUrl)
    }
    for (const { headers, body } of [...requests, ...responses]) {
      expect(JSON.stringify(headers)).not.toContain(e2eOrgModelKey)
      expect(body).not.toContain(e2eOrgModelKey)
    }
    const scan = await scanLocalDatabase(member)
    expect(scan).toContain(modelName)
    expect(scan).toContain(model.id)
    expect(scan).not.toContain(e2eOrgModelKey)
    expect(scan).not.toContain(orgProviderUrl)

    // Turned off, the next message fails at once with a clear error. No refresh runs first: the
    // page keeps its focus and this all happens well inside the five-minute refresh.
    await adminApi.request('PATCH', `admin/org-models/${model.id}`, { enabled: false })
    const refused = member.waitForResponse((response) => isChat(response.url()))
    await send(member, 'Hello again')
    const refusal = await refused
    expect(refusal.request().postData()).toContain(`"model":"${fakeOpenAiModelId}"`)
    expect(namesRow(await refusal.request().allHeaders(), model.id)).toBe(true)
    expect(refusal.status()).toBe(404)
    expect(await refusal.json()).toEqual({ error: { code: 'ORG_MODEL_UNAVAILABLE' } })
    // The chat's error says so, and so does the composer once the refresh drops the model.
    await expect(
      member.getByText('This model is no longer available. Choose another model to continue.').first(),
    ).toBeVisible()
    await expect(member.getByText(/Retrying \(/)).toHaveCount(0)
  }
  // The body's own failure wins; every removal still runs, and one that fails fails a passing test.
  const failure = await run().then(
    () => undefined,
    (error: unknown) => ({ error }),
  )
  await made.context?.close()
  // The model goes first: once its connection is gone, removing it is a 404, and the next connection to this URL
  // brings it back.
  const removals = [
    ...(await Promise.allSettled(made.modelId ? [removeQuietly(adminApi, `admin/org-models/${made.modelId}`)] : [])),
    ...(await Promise.allSettled([removeQuietly(adminApi, `admin/org-connections/${connection.id}`)])),
  ]
  if (failure) {
    throw failure.error
  }
  const failedRemoval = removals.find((removal) => removal.status === 'rejected')
  if (failedRemoval) {
    throw failedRemoval.reason
  }
})

test('a members-only model is absent signed out and present after signing in and reloading', async ({
  adminApi,
  browser,
  viewport,
}) => {
  test.slow()
  const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
    provider: 'custom',
    name: uniqueName('Org provider'),
    url: orgProviderUrl,
    apiKey: e2eOrgModelKey,
  })
  const {
    items: [model],
  } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
    providerConnectionId: connection.id,
    models: [{ model: fakeOpenAiModelId, name: uniqueName('Members model'), visibility: 'members' }],
  })
  // A connection with the URL of a removed one is that connection added back, so its model may keep an older name.
  const modelName = model.name
  const context = await browser.newContext({
    baseURL: adminAppUrl,
    viewport,
    storageState: { cookies: [], origins: [] },
  })
  try {
    // Signed out, the config the backend serves does not name it.
    const signedOut = await context.request.get(`${adminApiBaseUrl}/config`)
    expect(signedOut.ok()).toBe(true)
    expect(await signedOut.text()).not.toContain(modelName)

    const member = await context.newPage()
    await signInByEmailCode(member, uniqueEmail())
    await member.reload()
    await expect(member.locator('textarea')).toBeVisible()
    await member.getByTestId('model-selector-trigger').click()
    await expect(member.getByRole('button', { name: new RegExp(`^${escapeRegExp(modelName)}`) })).toBeVisible()
  } finally {
    await context.close()
    await removeQuietly(adminApi, `admin/org-models/${model.id}`)
    await removeQuietly(adminApi, `admin/org-connections/${connection.id}`)
  }
})

test(
  'removing a model and adding it back restores the same row, prices and name kept',
  { tag: '@narrow' },
  async ({ page, adminApi }) => {
    const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
      provider: 'custom',
      name: uniqueName('Org provider'),
      url: orgProviderUrl,
      apiKey: e2eOrgModelKey,
    })
    const {
      items: [model],
    } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
      providerConnectionId: connection.id,
      models: [{ model: fakeOpenAiModelId, name: uniqueName('Restored model'), prices: { input: 1, output: 3 } }],
    })
    // Adding a connection with a removed one's URL brings that connection back, so its model may keep an older name.
    const modelName = model.name
    try {
      await page.goto('/admin/thunderbolt/models')
      await page.getByRole('button', { name: `Open ${modelName}` }).click()
      await page.getByRole('button', { name: 'More' }).click()
      await page.getByRole('menuitem', { name: 'Remove' }).click()
      await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click()
      await expect(page.getByRole('button', { name: `Open ${modelName}` })).toHaveCount(0)

      // Adding the same model on the connection again brings the removed row back, not a new one.
      await page
        .getByRole('button', { name: /^(New Model|Add Model)$/ })
        .first()
        .click()
      await page.getByRole('combobox', { name: 'Connection' }).click()
      await page.getByRole('option', { name: connection.name }).click()
      const created = page.waitForResponse(
        (response) => pathOf(response.url()) === '/v1/admin/org-models' && response.request().method() === 'POST',
      )
      await page.getByRole('combobox', { name: 'Models', exact: true }).click()
      await page.getByRole('option', { name: /Fake Model/ }).click()
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'Add models', exact: true }).click()
      const [restored] = ((await (await created).json()) as { items: OrgModel[] }).items
      expect(restored).toMatchObject({ id: model.id, name: modelName })
      await expect(page.getByRole('button', { name: `Open ${modelName}` })).toBeVisible()
    } finally {
      await removeQuietly(adminApi, `admin/org-models/${model.id}`)
      await removeQuietly(adminApi, `admin/org-connections/${connection.id}`)
    }
  },
)

test('on a short screen the Add model form scrolls as one body and keeps its actions in view', async ({
  page,
  adminApi,
}) => {
  const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
    provider: 'custom',
    name: uniqueName('Org provider'),
    url: orgProviderUrl,
    apiKey: e2eOrgModelKey,
  })
  try {
    await page.setViewportSize({ width: page.viewportSize()?.width ?? 1280, height: 420 })
    await page.goto('/admin/thunderbolt/models')
    await page
      .getByRole('button', { name: /^(New Model|Add Model)$/ })
      .first()
      .click()
    await page.getByRole('combobox', { name: 'Connection' }).click()
    await page.getByRole('option', { name: connection.name }).click()
    await page.getByRole('combobox', { name: 'Models', exact: true }).click()
    await page.getByRole('option', { name: /Fake Model/ }).click()
    await page.keyboard.press('Escape')
    // Once its close animation ends, the picker takes focus back and scrolls itself into view.
    await expect(page.getByRole('combobox', { name: 'Models', exact: true })).toBeFocused()

    // One scroller holds the whole form: the connection picker scrolls out with the prices.
    const form = page.locator('form').filter({ has: page.getByLabel('Input price') })
    const scroller = form.locator('xpath=ancestor::div[contains(@class,"overflow-y-auto")][1]')
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
    expect(await form.locator('.overflow-y-auto').count()).toBe(0)
    await expect(page.getByRole('button', { name: 'Add models', exact: true })).toBeInViewport()
    await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight))
    await expect(page.getByLabel('Output price')).toBeInViewport()
    await expect(page.getByRole('button', { name: 'Add models', exact: true })).toBeInViewport()
  } finally {
    await removeQuietly(adminApi, `admin/org-connections/${connection.id}`)
  }
})

test('the model settings open at every width, the phone layout included', { tag: '@narrow' }, async ({ page }) => {
  await page.goto('/admin/thunderbolt/models')
  await page.getByRole('button', { name: 'Model settings' }).click()
  await expect(page.getByRole('switch', { name: 'Allow personal models' })).toBeVisible()
})

test('turning a connection off turns its models off, and turning it on leaves them off', async ({ page, adminApi }) => {
  const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
    provider: 'custom',
    name: uniqueName('Org provider'),
    url: orgProviderUrl,
    apiKey: e2eOrgModelKey,
  })
  const {
    items: [model],
  } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
    providerConnectionId: connection.id,
    models: [{ model: fakeOpenAiModelId, name: uniqueName('Switched model'), prices: { input: 1, output: 3 } }],
  })
  const modelEnabled = async () =>
    (await adminApi.request<{ items: OrgModel[] }>('GET', 'admin/org-models')).items.find(
      (item) => item.id === model.id,
    )?.enabled
  try {
    expect(await modelEnabled()).toBe(true)
    await page.goto('/admin/thunderbolt/connections')
    await page.getByRole('switch', { name: `Disable ${connection.name}` }).click()
    await expect(page.getByRole('switch', { name: `Enable ${connection.name}` })).toBeVisible()
    expect(await modelEnabled()).toBe(false)

    await page.getByRole('switch', { name: `Enable ${connection.name}` }).click()
    await expect(page.getByRole('switch', { name: `Disable ${connection.name}` })).toBeVisible()
    expect(await modelEnabled()).toBe(false)
  } finally {
    await removeQuietly(adminApi, `admin/org-models/${model.id}`)
    await removeQuietly(adminApi, `admin/org-connections/${connection.id}`)
  }
})

test('a model cannot be turned on while its connection is off, and can once it is back on', async ({
  page,
  adminApi,
}) => {
  const connection = await adminApi.request<OrgProviderConnection>('POST', 'admin/org-connections', {
    provider: 'custom',
    name: uniqueName('Org provider'),
    url: orgProviderUrl,
    apiKey: e2eOrgModelKey,
  })
  const {
    items: [model],
  } = await adminApi.request<{ items: OrgModel[] }>('POST', 'admin/org-models', {
    providerConnectionId: connection.id,
    models: [{ model: fakeOpenAiModelId, name: uniqueName('Locked model'), prices: { input: 1, output: 3 } }],
  })
  // A connection with the URL of a removed one is that connection added back, so its model may keep an older name.
  const modelName = model.name
  const modelEnabled = async () =>
    (await adminApi.request<{ items: OrgModel[] }>('GET', 'admin/org-models')).items.find(
      (item) => item.id === model.id,
    )?.enabled
  try {
    await adminApi.request('PATCH', `admin/org-connections/${connection.id}`, { enabled: false })
    expect(await modelEnabled()).toBe(false)
    await expect(adminApi.request('PATCH', `admin/org-models/${model.id}`, { enabled: true })).rejects.toThrow(
      'ORG_MODEL_CONNECTION_DISABLED',
    )
    expect(await modelEnabled()).toBe(false)

    await page.goto('/admin/thunderbolt/models')
    await expect(page.getByRole('switch', { name: `Enable ${modelName}` })).toBeDisabled()

    await adminApi.request('PATCH', `admin/org-connections/${connection.id}`, { enabled: true })
    await page.reload()
    await page.getByRole('switch', { name: `Enable ${modelName}` }).click()
    await expect(page.getByRole('switch', { name: `Disable ${modelName}` })).toBeVisible()
    expect(await modelEnabled()).toBe(true)
  } finally {
    await removeQuietly(adminApi, `admin/org-models/${model.id}`)
    await removeQuietly(adminApi, `admin/org-connections/${connection.id}`)
  }
})
