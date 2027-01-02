/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Helpers for the admin screens' Playwright specs.
 *
 * - **Naming:** an admin spec is `e2e/admin-<area>.spec.ts`, at the top of `e2e/`. Only the `admin`
 *   (desktop) and `admin-narrow` (400 px) projects run it, against the admin stack in
 *   `playwright.config.ts`: Vite on 1427, an OIDC-mode backend on 8008 with the admin server on 8009
 *   in the same process, and two login-hint IdPs (`adminIdpUrls`). A spec that changes an org-wide
 *   policy is `admin-<area>.policies.spec.ts` instead, which only `admin-policies` runs, after the
 *   other two.
 * - **Shared org:** every admin spec, in every worker, runs against the same organization. Use unique
 *   names and emails (`uniqueEmail`, `uniqueName`), never assert global counts or list positions,
 *   and never remove a bootstrap admin, so break-glass never fires by accident.
 * - **Fixtures:** `adminTest` signs this worker's bootstrap admin in once and gives every test a
 *   `page` signed in as that admin, plus `adminApi` to seed data over HTTP.
 */

import { readFile } from 'node:fs/promises'
import {
  expect,
  test as base,
  type APIRequestContext,
  type Browser,
  type Page,
  type Request,
  type Response,
  type ViewportSize,
} from '@playwright/test'
import {
  scimBasePath,
  type AdminConnectionDetail,
  type AdminMember,
  type AdminPassResponse,
  type CreateScimConnectionBody,
  type CreateScimConnectionResponse,
  type OrgDomain,
  type AdminGroup,
  type Page as ApiPage,
} from '../../shared/admin-api'
import { openSidebarOnMobile } from '../helpers'
import { adminSpareIdpSecretPrefix, encodeLoginHint, type IdpIdentity } from './mock-idp'

// Matches testSignInOtp in backend/src/auth/otp-constants.ts (NODE_ENV=test only).
export const e2eSignInCode = '12345678'

export const adminAppUrl = 'http://localhost:1427'
export const adminBackendUrl = 'http://localhost:8008'

/** The admin backend's API base, for raw requests such as SCIM (`${adminApiBaseUrl}/api/auth/scim/v2/Users`). */
export const adminApiBaseUrl = `${adminBackendUrl}/v1`

/** The admin server's API base: the only place the admin API (`/v1/admin/*`) is served. */
export const adminServerApiUrl = 'http://localhost:8009/v1'

/** `env` backs the deployment's `sso` connection; `spare` is free for a spec to register as a new connection. */
export const adminIdpUrls = { env: 'http://localhost:9882', spare: 'http://localhost:9883' }

/** The mock SAML IdP (`e2e/mock-saml-idp.ts`), for specs that register a SAML connection. */
export const adminSamlIdpUrl = 'http://localhost:9877'

/** The mock DNS server's control port (`e2e/admin/mock-dns.ts`). */
const adminDnsControlUrl = `http://localhost:${process.env.ADMIN_DNS_CONTROL_PORT ?? 9885}`

export const uniqueEmail = (prefix = 'member') => `${prefix}-${crypto.randomUUID()}@thunderbolt.test`

export const uniqueName = (prefix: string) => `${prefix} ${crypto.randomUUID().slice(0, 8)}`

/** Escapes text for use inside a RegExp, for accessible names that start with a user-chosen name. */
export const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

type StorageState = Awaited<ReturnType<Awaited<ReturnType<Browser['newContext']>>['storageState']>>

export type AdminSession = { email: string; token: string; storageState: StorageState }

export type SeededMember = { userId: string; email: string; token: string }

/** The bearer token the app stored after signing in. */
const readStoredToken = (storageState: StorageState) => {
  const entry = storageState.origins
    .find((origin) => origin.origin === adminAppUrl)
    ?.localStorage.find((item) => item.name === 'thunderbolt_auth_token')
  const token = entry && (JSON.parse(entry.value) as { token?: string }).token
  if (!token) {
    throw new Error('Signed in, but the app stored no auth token')
  }
  return token
}

const signedInTimeoutMs = 30_000

/** The backend refuses a second code for one address within 15 s; past that, it answers again. */
export const otpCooldownMs = 15_250

/**
 * Sign in by email code on the SSO deployment's fallback page, then wait for the chat UI. When the
 * address asked for a code moments ago (a worker restarted), wait out the backend's cooldown once.
 */
export const signInByEmailCode = async (page: Page, email: string) => {
  await closeSyncSetupWhenItOpens(page)
  await page.goto('/sign-in/email-code')
  await page.getByPlaceholder('Email', { exact: true }).fill(email)
  const requestCode = async () => {
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === '/v1/waitlist/join')
    await page.getByRole('button', { name: 'Continue', exact: true }).click()
    return (await response).status()
  }
  if ((await requestCode()) === 429) {
    await page.waitForTimeout(otpCooldownMs)
    expect(await requestCode()).toBe(200)
  }
  await page.locator('input[autocomplete="one-time-code"]').fill(e2eSignInCode)
  await waitForChatPastSyncSetup(page)
}

/** The encrypted-sync setup wizard the app opens after sign-in. */
const syncSetupDialog = (page: Page) => page.getByRole('dialog', { name: 'Set up encrypted sync', exact: true })

/**
 * Close the "Set up encrypted sync" wizard whenever its Close button shows. No `times` limit, unlike
 * `dismissAutomaticSyncSetup`: the app opens it after sign-in, possibly after the chat has rendered, and
 * may reopen it, and no admin spec uses it on purpose. A handler only fires once Close is visible, so a
 * wizard still preparing blocks actions until Close appears, then gets closed.
 */
const closeSyncSetupWhenItOpens = (page: Page) =>
  page.addLocatorHandler(syncSetupDialog(page).getByRole('button', { name: 'Close', exact: true }), async (close) => {
    await close.click()
  })

/** Wait for the chat `textarea` with the wizard gone. On failure the page state is attached. */
const waitForChatPastSyncSetup = async (page: Page) => {
  const deadline = Date.now() + signedInTimeoutMs
  try {
    await expect(page.locator('textarea')).toBeVisible({ timeout: signedInTimeoutMs })
    await expect(syncSetupDialog(page)).toBeHidden({ timeout: Math.max(deadline - Date.now(), 1) })
  } catch (error) {
    // Best effort: a closed page or crashed browser must not replace the sign-in error.
    await attachSignInState(page).catch(() => undefined)
    throw error
  }
}

/** Attach a screenshot and the body's aria snapshot, so a failed sign-in shows what covered the page. */
const attachSignInState = async (page: Page) => {
  const testInfo = base.info()
  await testInfo.attach('sign-in-screenshot', { body: await page.screenshot(), contentType: 'image/png' })
  await testInfo.attach('sign-in-aria-snapshot', {
    body: await page.locator('body').ariaSnapshot(),
    contentType: 'text/plain',
  })
}

/**
 * Ask for an email code for `email` and sign in with it, over HTTP. Answers the sign-in response, or the
 * code request's when the backend refused to send one (a 429 within `otpCooldownMs`). It never retries.
 */
export const requestEmailCodeSignIn = async (request: APIRequestContext, email: string) => {
  const headers = { Origin: adminAppUrl }
  const join = await request.post(`${adminApiBaseUrl}/waitlist/join`, { data: { email }, headers })
  if (!join.ok()) {
    return join
  }
  const { challengeToken } = (await join.json()) as { challengeToken?: string }
  return request.post(`${adminApiBaseUrl}/api/auth/sign-in/email-otp`, {
    data: { email, otp: e2eSignInCode },
    headers: { ...headers, 'x-challenge-token': challengeToken ?? '' },
  })
}

/**
 * Ask to join the waitlist, leaving a pending request. The e2e deployment has open sign-up on, which
 * admits every address and writes no waitlist row, so `email` must sit on a domain an identity
 * provider claims (`seedClaimedDomain`), the one place open sign-up doesn't reach.
 */
export const joinWaitlist = async (request: APIRequestContext, email: string) => {
  const join = await request.post(`${adminApiBaseUrl}/waitlist/join`, {
    data: { email },
    headers: { Origin: adminAppUrl },
  })
  expect(join.ok(), `waitlist/join answered ${join.status()}`).toBe(true)
}

/**
 * A verified domain claimed by a new OIDC connection, so open sign-up doesn't admit its addresses
 * and the waitlist keeps their requests. `release` removes the claim and the domain (once is enough), after which
 * an approved address is admitted by the waitlist rule; retire the
 * connection with `retireConnection`.
 */
export const seedClaimedDomain = async (adminApi: AdminApiRequest, request: APIRequestContext) => {
  const connection = await adminApi.seedOidcConnection()
  const name = `e2e-${crypto.randomUUID().slice(0, 8)}.test`
  const domain = await adminApi.request<OrgDomain>('POST', 'admin/domains', { domain: name })
  await publishTxtRecord(request, domain.record)
  await adminApi.request('POST', `admin/domains/${domain.id}/verify`)
  await adminApi.request('PUT', `admin/domains/${domain.id}/claim`, { identityConnectionId: connection.id })
  let released = false
  return {
    name,
    release: async () => {
      if (released) {
        return
      }
      released = true
      await adminApi.request('DELETE', `admin/domains/${domain.id}/claim`)
      await adminApi.request('DELETE', `admin/domains/${domain.id}`)
      await retireConnection(adminApi, connection.id)
    },
  }
}

/** Sign an address in over HTTP, without a browser. */
const signInByApi = async (request: APIRequestContext, email: string): Promise<SeededMember> => {
  const signIn = await requestEmailCodeSignIn(request, email)
  expect(signIn.ok(), `${new URL(signIn.url()).pathname} answered ${signIn.status()}`).toBe(true)
  const token = signIn.headers()['set-auth-token']
  const { user } = (await signIn.json()) as { user: { id: string } }
  return { userId: user.id, email, token }
}

/** Trade an app session token for an admin pass on the public server, as the admin screens do. */
export const mintAdminPass = (request: APIRequestContext, token: string) =>
  request.post(`${adminApiBaseUrl}/admin-pass`, { headers: { Authorization: `Bearer ${token}`, Origin: adminAppUrl } })

/** Mint again this long before a pass expires. */
const passRenewBeforeMs = 30_000

/**
 * The admin API over HTTP, as the worker's bootstrap admin: on the admin server, with a pass minted
 * from `token` and minted again shortly before it expires. Paths are relative to its `/v1/`.
 */
export const createAdminApiRequest = (request: APIRequestContext, token: string) => {
  const held: { pass?: string; expiresAtMs: number } = { expiresAtMs: 0 }
  const currentPass = async () => {
    if (held.pass && held.expiresAtMs - Date.now() > passRenewBeforeMs) {
      return held.pass
    }
    const minted = await mintAdminPass(request, token)
    if (!minted.ok()) {
      throw new Error(`POST admin-pass answered ${minted.status()}: ${await minted.text()}`)
    }
    const { pass, expiresIn } = (await minted.json()) as AdminPassResponse
    Object.assign(held, { pass, expiresAtMs: Date.now() + expiresIn * 1000 })
    return pass
  }

  const call = async <T>(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown) => {
    const response = await request.fetch(`${adminServerApiUrl}/${path}`, {
      method,
      data: body,
      headers: { Authorization: `Bearer ${await currentPass()}`, Origin: adminAppUrl },
    })
    if (!response.ok()) {
      throw new Error(`${method} ${path} answered ${response.status()}: ${await response.text()}`)
    }
    return (response.status() === 204 ? undefined : await response.json()) as T
  }

  return {
    request: call,
    /** A new member, signed in by email code over HTTP (open sign-up admits them). */
    seedMember: () => signInByApi(request, uniqueEmail()),
    findMember: async (email: string) => {
      const page = await call<ApiPage<AdminMember>>('GET', `admin/members?q=${encodeURIComponent(email)}`)
      const member = page.items.find((item) => item.email === email)
      if (!member) {
        throw new Error(`No member ${email}`)
      }
      return member
    },
    /** The id of the connection or local group named `name`, for a test that created it in the UI. */
    connectionIdByName: async (name: string) => {
      const connections = await call<{ items: { id: string; name: string }[] }>('GET', 'admin/connections')
      return connections.items.find((connection) => connection.name === name)!.id
    },
    groupIdByName: async (name: string) => {
      const groups = await call<ApiPage<AdminGroup>>('GET', 'admin/groups?limit=100&source=local')
      return groups.items.find((group) => group.name === name)!.id
    },
    /** Change an organization policy, which records one `org_policy.updated` event when the value differs. */
    setPolicy: (key: string, value: boolean) => call('PATCH', 'admin/policies', { [key]: value }),
    grantAdmin: (userId: string) => call<AdminMember>('POST', `admin/members/${userId}/roles`, { role: 'admin' }),
    revokeAdmin: (userId: string) => call<AdminMember>('DELETE', `admin/members/${userId}/roles/admin`),
    seedGroup: async ({ name = uniqueName('Group'), memberIds = [] }: { name?: string; memberIds?: string[] } = {}) => {
      const group = await call<AdminGroup>('POST', 'admin/groups', { name })
      for (const userId of memberIds) {
        await call('POST', `admin/groups/${group.id}/members`, { userId })
      }
      return group
    },
    /**
     * An OIDC connection on the spare IdP, which signs in whoever `routeIdpIdentity` names. The IdP
     * accepts only secrets starting with `adminSpareIdpSecretPrefix`.
     */
    seedOidcConnection: ({
      name = uniqueName('IdP'),
      providerId = `idp-${crypto.randomUUID().slice(0, 8)}`,
      clientSecret = `${adminSpareIdpSecretPrefix}${crypto.randomUUID()}`,
      identityConnectionId,
    }: { name?: string; providerId?: string; clientSecret?: string; identityConnectionId?: string } = {}) =>
      call<AdminConnectionDetail>('POST', 'admin/connections/sso', {
        name,
        providerId,
        protocol: { oidc: { issuer: adminIdpUrls.spare, clientId: 'thunderbolt-admin-e2e', clientSecret } },
        identityConnectionId,
      }),
    seedScimConnection: (body: CreateScimConnectionBody = { name: uniqueName('SCIM') }) =>
      call<CreateScimConnectionResponse>('POST', 'admin/connections/scim', body),
  }
}

export type AdminApiRequest = ReturnType<typeof createAdminApiRequest>

/** Retire a connection a test created, SCIM side first, so the shared org keeps only live connections. */
export const retireConnection = async (adminApi: AdminApiRequest, connectionId: string) => {
  const read = () => adminApi.request<AdminConnectionDetail>('GET', `admin/connections/${connectionId}`)
  const detail = await read()
  if (detail.status === 'active' && detail.scim) {
    await adminApi.request('POST', `admin/connections/${connectionId}/scim/retire`)
  }
  if (!detail.sso || detail.status === 'retired') {
    return
  }
  await expect.poll(async () => (await read()).status).not.toBe('scim_retiring')
  await adminApi.request('POST', `admin/connections/${connectionId}/retire`)
}

/** A route any signed-in member may call: 401 once their access is gone. */
export const canaryStatus = async (request: APIRequestContext, token: string) =>
  (
    await request.get(`${adminApiBaseUrl}/encryption/canary`, { headers: { Authorization: `Bearer ${token}` } })
  ).status()

/** Ask for an email code and sign in over HTTP, waiting out the code cooldown once if it refuses. */
export const requestEmailCodeSignInPastCooldown = async (request: APIRequestContext, email: string) => {
  const first = await requestEmailCodeSignIn(request, email)
  if (first.status() !== 429) {
    return first
  }
  await new Promise((done) => setTimeout(done, otpCooldownMs))
  return requestEmailCodeSignIn(request, email)
}

/** The HTTP status of an email-code sign-in for `email` right now: 200 when allowed, 403 when access is refused. Waits out the code cooldown once. */
export const signInStatus = async (request: APIRequestContext, email: string) =>
  (await requestEmailCodeSignInPastCooldown(request, email)).status()

/** SCIM requests as the identity provider makes them, with a connection's token. */
export const createScimClient = (request: APIRequestContext, token: string) => {
  const send = (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) =>
    request.fetch(`${adminApiBaseUrl}${scimBasePath}${path}`, {
      method,
      data: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/scim+json' },
    })
  return {
    /** A new SCIM user for `email`, whose `externalId` an SSO side matches on. Resolves to its SCIM id. */
    createUser: async (email: string, externalId: string = crypto.randomUUID()) => {
      const response = await send('POST', '/Users', {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        externalId,
        userName: email,
        name: { givenName: 'E2E', familyName: 'Member' },
        emails: [{ value: email, type: 'work', primary: true }],
        active: true,
      })
      expect(response.status(), await response.text()).toBe(201)
      return ((await response.json()) as { id: string }).id
    },
    setActive: async (scimId: string, active: boolean) => {
      const response = await send('PATCH', `/Users/${scimId}`, {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [{ op: 'replace', path: 'active', value: active }],
      })
      expect(response.ok(), await response.text()).toBe(true)
    },
  }
}

/**
 * Publish a TXT record on the mock DNS server the admin backend resolves through
 * (`TEST_DNS_SERVERS`), so verifying the domain it names succeeds.
 */
export const publishTxtRecord = async (request: APIRequestContext, record: { name: string; value: string }) => {
  const response = await request.put(`${adminDnsControlUrl}/txt`, { data: record })
  expect(response.status()).toBe(204)
}

/**
 * The status a member's token gets from an admin route: 200 while they're an admin, 403 once they
 * aren't. The mint answers first; past it, the admin server re-checks with the pass.
 */
export const adminRouteStatus = async (request: APIRequestContext, token: string) => {
  const minted = await mintAdminPass(request, token)
  if (!minted.ok()) {
    return minted.status()
  }
  const { pass } = (await minted.json()) as AdminPassResponse
  return (
    await request.get(`${adminServerApiUrl}/admin/members?limit=1`, { headers: { Authorization: `Bearer ${pass}` } })
  ).status()
}

/** The admin backend's stdout, as `playwright.config.ts` tees it. */
const adminBackendLog = new URL('./backend.log', import.meta.url)

/**
 * The link of the latest invitation to `email`, read from the admin backend's dev log (no email is
 * sent in tests). Waits for the line to appear.
 */
export const readInviteUrl = async (email: string): Promise<string> => {
  const pattern = new RegExp(
    `Invitation URL for ${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(no email sent\\): (\\S+)`,
    'g',
  )
  const latest = async () => {
    const log = await readFile(adminBackendLog, 'utf8').catch(() => '')
    return [...log.matchAll(pattern)].at(-1)?.[1] ?? null
  }
  await expect.poll(latest, { message: `an invitation link for ${email}` }).not.toBeNull()
  return (await latest())!
}

/** Make the next IdP sign-in on this page, OIDC or SAML, arrive as `identity`. */
export const routeIdpIdentity = async (page: Page, identity: IdpIdentity) => {
  const signInUrls = [...Object.values(adminIdpUrls).map((idp) => `${idp}/authorize*`), `${adminSamlIdpUrl}/saml/sso*`]
  for (const signInUrl of signInUrls) {
    await page.route(signInUrl, (route) => {
      const url = new URL(route.request().url())
      url.searchParams.set('login_hint', encodeLoginHint(identity))
      return route.continue({ url: url.toString() })
    })
  }
}

/**
 * A fresh browser enters `identity.email` on the sign-in screen, picks `connectionName` from the
 * choice it offers, and signs in as `identity`. Resolves once it lands in the app or on the SSO error page.
 */
export const signInThroughConnection = async (
  browser: Browser,
  viewport: ViewportSize | null,
  connectionName: string,
  identity: IdpIdentity,
) => {
  const context = await browser.newContext({
    baseURL: adminAppUrl,
    viewport,
    storageState: { cookies: [], origins: [] },
  })
  const page = await context.newPage()
  await routeIdpIdentity(page, identity)
  await page.goto('/')
  await page.getByRole('textbox', { name: 'Work email' }).fill(identity.email)
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await page.getByRole('button', { name: connectionName, exact: true }).click()
  await page.waitForURL(/\/(chats|sso-error)/, { timeout: 30_000 })
  return { page, close: () => context.close() }
}

/**
 * Pick `date` in the empty date field labelled `label`: open its calendar, page from this month to the
 * date's month, and click the day. Labels are the English ones the app renders in the e2e locale.
 */
export const pickDate = async (page: Page, label: string, date: Date) => {
  const month = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' }).format(date)
  const step = date > new Date() ? 'Next month' : 'Previous month'
  await page.getByLabel(label, { exact: true }).click()
  const grid = page.getByRole('grid')
  for (let pages = 0; (await grid.getAttribute('aria-label')) !== month; pages++) {
    expect(pages, `the calendar never reached ${month}`).toBeLessThan(120)
    await page.getByRole('button', { name: step }).click()
  }
  const day = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(date)
  // The day button's name says "Today, " and ", selected" around the date when they apply.
  await grid.getByRole('button', { name: new RegExp(`^(Today, )?${day}(, selected)?$`) }).click()
}

/** Open the sidebar (a drawer at phone width), then switch it to the Admin section. */
/** Open an item's panel on an admin list page by clicking its row, as a person does. */
export const openAdminRow = async (page: Page, path: string, name: string) => {
  await page.goto(path)
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click()
}

/**
 * Open Members searched for `q`. Search narrows every row (members, link reviews, invitations), so
 * a row in the dimmed tail shows without paging through the org's members.
 */
export const searchMembers = async (page: Page, q: string) => {
  await page.goto('/admin/members')
  // Wait for the page itself: a toggle clicked while it is still mounting can miss.
  await expect(page.getByRole('heading', { name: 'Members', level: 1 })).toBeVisible()
  // The page's search toggle; on desktop the sidebar's app-wide Search comes first.
  await page.getByRole('button', { name: 'Search', exact: true }).last().click()
  await page.getByPlaceholder('Search members').fill(q)
}

/** Open a member's panel: search Members for their email, then click their row. */
export const openMember = async (page: Page, email: string) => {
  await searchMembers(page, email)
  await page.getByText(email, { exact: true }).first().click()
}

/**
 * The open panel's ⋯ menu button: in the side panel on desktop, in the panel's dialog at phone width.
 * Scoped to the panel because a page can have a ⋯ of its own.
 */
export const panelMenu = (page: Page) =>
  page.getByRole('complementary').or(page.getByRole('dialog')).getByRole('button', { name: 'More', exact: true })

/** Close the open panel; at phone width it covers the list, which reads as hidden until it closes. */
export const closePanel = async (page: Page) => {
  // "Close details" in the desktop side panel; the phone overlay's own close button says "Close".
  await page
    .getByRole('button', { name: /^Close( details)?$/ })
    .first()
    .click()
}

/** Pick `item` from the open panel's ⋯ menu. */
export const choosePanelAction = async (page: Page, item: string) => {
  await panelMenu(page).click()
  await page.getByRole('menuitem', { name: item, exact: true }).click()
}

export const openAdminSection = async (page: Page) => {
  await openSidebarOnMobile(page)
  await page.getByRole('navigation', { name: 'Sidebar sections' }).getByRole('button', { name: 'Admin' }).click()
}

/**
 * `page` is signed in as this worker's bootstrap admin (`<adminKey>-<parallelIndex>@thunderbolt.test`,
 * signed in once per worker), and `adminApi` calls the admin API as them. `memberPage` opens a new
 * page signed in as a fresh member, in this project's viewport.
 */
export const adminTest = base.extend<
  { adminApi: AdminApiRequest; memberPage: () => Promise<{ page: Page; email: string; token: string }> },
  { adminSession: AdminSession }
>({
  adminSession: [
    async ({ browser }, use, workerInfo) => {
      const { adminKey } = workerInfo.project.metadata as { adminKey?: string }
      if (!adminKey) {
        throw new Error(`Project ${workerInfo.project.name} has no metadata.adminKey; see playwright.config.ts`)
      }
      // No two workers running at once share a parallelIndex, so the address is this worker's alone.
      const email = `${adminKey}-${workerInfo.parallelIndex}@thunderbolt.test`
      const context = await browser.newContext({ baseURL: adminAppUrl })
      await signInByEmailCode(await context.newPage(), email)
      const storageState = await context.storageState()
      await context.close()
      await use({ email, token: readStoredToken(storageState), storageState })
    },
    { scope: 'worker', timeout: 90_000 },
  ],
  storageState: async ({ adminSession }, use) => {
    await use(adminSession.storageState)
  },
  adminApi: async ({ request, adminSession }, use) => {
    await use(createAdminApiRequest(request, adminSession.token))
  },
  memberPage: async ({ browser, viewport }, use) => {
    const contexts: Awaited<ReturnType<Browser['newContext']>>[] = []
    await use(async () => {
      // The test runner applies the `storageState` fixture (the admin's) to every new context: start empty.
      const context = await browser.newContext({
        baseURL: adminAppUrl,
        viewport,
        storageState: { cookies: [], origins: [] },
      })
      contexts.push(context)
      const page = await context.newPage()
      const email = uniqueEmail()
      await signInByEmailCode(page, email)
      return { page, email, token: readStoredToken(await context.storageState()) }
    })
    await Promise.all(contexts.map((context) => context.close()))
  },
})

type Unread = 'timed out' | 'failed'

/** Why a body or header read came back empty, so a red run names its cause. */
type UnreadCause = { unread: Unread; method: string; status?: number; error?: string; failure?: string }

type RecordedResponse = { url: string; headers: Record<string, string>; body: string } & Partial<UnreadCause>

type RecordedRequest = { url: string; headers: Record<string, string>; body: string } & Partial<UnreadCause>

type Outcome<T> = { value: T } | { unread: Unread; error?: string }

/** `work`'s result, or why there is none: it ran past `ms`, or threw (with the error's text). */
const within = async <T>(ms: number, work: () => Promise<T>): Promise<Outcome<T>> => {
  const timer: { id?: ReturnType<typeof setTimeout> } = {}
  const timeout = new Promise<Outcome<T>>((resolve) => {
    timer.id = setTimeout(() => resolve({ unread: 'timed out' }), ms)
  })
  const attempt = async (): Promise<Outcome<T>> => {
    try {
      return { value: await work() }
    } catch (error) {
      return { unread: 'failed', error: String(error) }
    }
  }
  try {
    return await Promise.race([attempt(), timeout])
  } finally {
    clearTimeout(timer.id)
  }
}

/**
 * A response with every header and its body, or why the body went unread: it never ended within
 * `ms`, or failed, with the error, status, method and the request's own failure. A CORS preflight
 * has no body to read.
 */
const readResponse = async (response: Response, ms: number): Promise<RecordedResponse> => {
  const base = { url: response.url(), headers: await response.allHeaders() }
  const request = response.request()
  if (request.method() === 'OPTIONS') {
    return { ...base, body: '' }
  }
  const body = await within(ms, () => response.text())
  if (!('unread' in body)) {
    return { ...base, body: body.value }
  }
  // Playwright can't hand over a body a response declared empty (a 202 or a session close); there is nothing in it.
  if (base.headers['content-length'] === '0') {
    return { ...base, body: '' }
  }
  return {
    ...base,
    body: '',
    unread: body.unread,
    method: request.method(),
    status: response.status(),
    error: body.error,
    failure: request.failure()?.errorText,
  }
}

/** A finished or failed request with every header it went out with, raw ones included. */
const readRequest = async (request: Request, ms: number): Promise<RecordedRequest> => {
  const base = { url: request.url(), body: request.postData() ?? '' }
  const headers = await within(ms, () => request.allHeaders())
  return 'unread' in headers
    ? {
        ...base,
        headers: request.headers(),
        unread: headers.unread,
        method: request.method(),
        error: headers.error,
        failure: request.failure()?.errorText,
      }
    : { ...base, headers: headers.value }
}

/** How long `settled` waits for the backend requests in flight to end. */
const settleTimeoutMs = 15_000

/**
 * Every request a page makes from now on, and every response from the backend or the admin server, with all headers and bodies.
 * `settled` waits until no backend request (but the sign-in reads) is in flight and every body is read: call it before a
 * full navigation, which would abandon a body still being read, and before reading the record.
 */
export const recordTraffic = (page: Page) => {
  const requests: Promise<RecordedRequest>[] = []
  const responses: Promise<RecordedResponse>[] = []
  const inFlight = new Set<Request>()
  const isBackend = (url: string) => url.startsWith(adminBackendUrl) || url.startsWith(adminServerApiUrl)
  // The sign-in page's session reads are left out: a navigation abandons them with no finish or
  // failure event, and their bodies are already allowed to go unread (`mayGoUnread`).
  page.on('request', (request: Request) => {
    if (isBackend(request.url()) && !mayGoUnread(request.url())) {
      inFlight.add(request)
    }
  })
  // Read once a request ends: before that, its raw headers can wait on a response that never comes.
  const recordRequest = (request: Request) => {
    inFlight.delete(request)
    requests.push(readRequest(request, 5_000))
  }
  page.on('requestfinished', recordRequest)
  page.on('requestfailed', recordRequest)
  page.on('response', (response: Response) => {
    if (isBackend(response.url())) {
      responses.push(readResponse(response, 5_000))
    }
  })
  const settled = async () => {
    // A red run lists what was still in flight.
    await expect
      .poll(() => [...inFlight].map((request) => `${request.method()} ${request.url()}`), { timeout: settleTimeoutMs })
      .toEqual([])
    await Promise.all([...requests, ...responses])
  }
  return { requests: () => Promise.all(requests), responses: () => Promise.all(responses), settled }
}

/**
 * Responses whose body may go unread: the sign-in page's session reads and sign-in, whose bodies its
 * navigation abandons. Better Auth answers them from the session alone, never from org data.
 */
export const mayGoUnread = (url: string) => new URL(url).pathname.startsWith('/v1/api/auth/')

/**
 * Whether an unread response body can't hold any of `secrets`: its uncompressed length, as declared,
 * is shorter than the shortest of them. The page itself can drop a body it doesn't want (the MCP
 * client aborts a refused GET), and such a body is still proven clean, so the scans stay strict.
 */
export const isTooShortToHold = (
  response: { headers: Record<string, string>; unread?: Unread },
  secrets: string[],
): boolean =>
  response.unread !== undefined &&
  response.headers['content-encoding'] === undefined &&
  Number(response.headers['content-length']) <
    Math.min(...secrets.map((secret) => new TextEncoder().encode(secret).length))
