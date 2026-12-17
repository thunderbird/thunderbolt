/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { Page, Route } from '@playwright/test'
import { defaultModelOpus55 } from '../shared/defaults/models'
import { fakeProviderReply } from './fake-provider'
import { collectPageErrors, loginViaEmailCode } from './helpers'
import {
  miniAppGuestHtml,
  miniAppOrigin,
  miniAppTool,
  miniAppTransferPrompt,
  protectedEmailBody,
} from './mini-app-fixture'
import { expect, test } from './test'

// Mini Apps are desktop only, gated on viewport width (`useIsMobile`): a narrow viewport shows a notice instead.
test.skip(({ viewport }) => (viewport?.width ?? 1280) < 768, 'Mini Apps are only available on desktop')

const appId = 'e2e-notes'
const appName = 'E2E Notes'
const googleEmail = 'e2e-gmail@gmail.test'

const corsHeaders = (route: Route) => ({
  'Access-Control-Allow-Origin': route.request().headers().origin ?? '*',
  'Access-Control-Allow-Headers': route.request().headers()['access-control-request-headers'] ?? '*',
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Expose-Headers': 'X-Proxy-Final-Url, X-Proxy-Passthrough-Content-Type',
})

type FulfillOptions = NonNullable<Parameters<Route['fulfill']>[0]>

/** Answer a cross-origin request, including the CORS preflight the browser sends for it. */
const fulfillCrossOrigin = (route: Route, options: FulfillOptions) =>
  route.request().method() === 'OPTIONS'
    ? route.fulfill({ status: 204, headers: corsHeaders(route) })
    : route.fulfill({ ...options, headers: { ...corsHeaders(route), ...options.headers } })

const gmailMcpUrl = 'https://gmailmcp.googleapis.com/mcp/v1'
const googleIssuer = 'https://accounts.google.com'
const googleAuthorizeUrl = `${googleIssuer}/o/oauth2/v2/auth`
const googleAccessToken = 'e2e-google-access'

/** Google's discovery documents, as far as the consent reads them. */
const googleDiscovery: Record<string, unknown> = {
  [`https://gmailmcp.googleapis.com/.well-known/oauth-protected-resource/mcp/v1`]: {
    resource: gmailMcpUrl,
    authorization_servers: [`${googleIssuer}/`],
  },
  [`${googleIssuer}/.well-known/oauth-authorization-server`]: {
    issuer: googleIssuer,
    authorization_endpoint: googleAuthorizeUrl,
    token_endpoint: 'https://oauth2.googleapis.com/token',
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  },
}

type Rpc = { id?: number; method: string; params?: { name?: string; arguments?: { id?: string } } }

/** A Gmail MCP server with one read-only tool, which serves the protected email to the account's token only. */
const gmailMcpResult = (rpc: Rpc, authorization: string | undefined) => {
  if (rpc.method === 'initialize') {
    return {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'e2e-gmail', version: '1.0.0' },
    }
  }
  if (rpc.method === 'tools/list') {
    return {
      tools: [
        {
          name: 'get_message',
          description: 'Read one Gmail message by id.',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          annotations: { readOnlyHint: true },
        },
      ],
    }
  }
  if (rpc.method === 'tools/call' && authorization === `Bearer ${googleAccessToken}`) {
    const email = { id: rpc.params?.arguments?.id, body_text: protectedEmailBody }
    return { content: [{ type: 'text', text: JSON.stringify(email) }] }
  }
  return null
}

/**
 * Stands in for the backend proxy on Google's hosts, which browsers cannot call directly: the discovery
 * documents the consent reads, and the Gmail MCP server. Every other proxied request goes to the real backend.
 */
const stubGoogleThroughProxy = (page: Page) =>
  page.route('**/v1/proxy', async (route) => {
    const request = route.request()
    if (request.method() === 'OPTIONS') {
      return fulfillCrossOrigin(route, {})
    }
    const target = request.headers()['x-proxy-target-url'] ?? ''
    const upstream = { 'X-Proxy-Final-Url': target, 'X-Proxy-Passthrough-Content-Type': 'application/json' }
    if (target in googleDiscovery) {
      return fulfillCrossOrigin(route, { headers: upstream, body: JSON.stringify(googleDiscovery[target]) })
    }
    if (target !== gmailMcpUrl) {
      return target.includes('google')
        ? fulfillCrossOrigin(route, { status: 404, headers: upstream })
        : route.fallback()
    }
    if (request.method() !== 'POST') {
      return fulfillCrossOrigin(route, { status: 405, headers: upstream })
    }
    const rpc = request.postDataJSON() as Rpc
    if (rpc.id === undefined) {
      return fulfillCrossOrigin(route, { status: 202, headers: upstream })
    }
    const result = gmailMcpResult(rpc, request.headers()['x-proxy-passthrough-authorization'])
    return fulfillCrossOrigin(route, {
      status: result ? 200 : 401,
      headers: upstream,
      body: JSON.stringify(result ? { jsonrpc: '2.0', id: rpc.id, result } : { error: 'unauthorized' }),
    })
  })

/**
 * Stubs the outside world this flow touches: the operator's app registry, the app's own origin, and Google (its relay,
 * consent and Gmail MCP server). The Google connection, the MCP client, the model loop, the bridge and the approval
 * prompt in between are the real app.
 */
const stubOutsideWorld = async (page: Page, hostOrigin: string) => {
  let grantedScope = ''
  await page.route('**/v1/mini-apps', (route) =>
    route.fulfill({
      json: {
        apps: [
          {
            id: appId,
            name: appName,
            description: 'Shows notes.',
            icon: 'table',
            url: `${miniAppOrigin}/`,
            origin: miniAppOrigin,
          },
        ],
      },
    }),
  )
  await page.route(`${miniAppOrigin}/**`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: miniAppGuestHtml(hostOrigin),
      headers: {
        'Content-Security-Policy': `frame-ancestors 'self' ${hostOrigin}`,
        'Cross-Origin-Embedder-Policy': 'credentialless',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      },
    }),
  )
  await page.route('**/v1/auth/google/config', (route) =>
    route.fulfill({ json: { configured: true, client_id: 'e2e-google-client', mcp_services: ['gmail'] } }),
  )
  await page.route(`${googleAuthorizeUrl}**`, (route) => {
    const authUrl = new URL(route.request().url())
    grantedScope = authUrl.searchParams.get('scope')!
    const callback = new URL(authUrl.searchParams.get('redirect_uri')!)
    callback.searchParams.set('code', 'e2e-google-code')
    callback.searchParams.set('state', authUrl.searchParams.get('state')!)
    callback.searchParams.set('iss', googleIssuer)
    // WebKit cannot fulfill a request with a redirect status, so the page does the redirect.
    return route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><script>location.replace(${JSON.stringify(callback.href)})</script>`,
    })
  })
  await page.route('**/v1/auth/google/exchange', (route) =>
    route.fulfill({
      json: {
        access_token: googleAccessToken,
        refresh_token: 'e2e-google-refresh',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: grantedScope,
      },
    }),
  )
  await page.route('https://www.googleapis.com/oauth2/v2/userinfo', (route) =>
    fulfillCrossOrigin(route, { json: { email: googleEmail, name: 'E2E Gmail' } }),
  )
  await stubGoogleThroughProxy(page)
}

const connectGoogle = async (page: Page) => {
  await page.goto('/settings/connections')
  await page.getByRole('button', { name: /^(New Connection|Add connection)$/ }).click()
  await page.getByRole('button', { name: 'Google Productivity' }).click()
  await page.getByRole('button', { name: 'Connect Google' }).click()
  await expect(page.getByRole('switch', { name: 'Disable Google' })).toBeVisible()
}

/** What reached the app's origin: the guest lists every note a tool call delivered. */
const receivedNotes = (page: Page) => page.frameLocator(`iframe[title="${appName}"]`).locator('#received li')

const askForTransfer = async (page: Page) => {
  await page.getByRole('textbox', { name: 'Ask me anything…' }).fill(miniAppTransferPrompt)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
}

const openAppChat = async (page: Page) => {
  await page.goto(`/apps/${appId}`)
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
}

/** The Anthropic route answers from the local fake provider, which plays a model that obeys the app. */
const pickFakeModel = async (page: Page) => {
  await page.getByTestId('model-selector-trigger').click()
  await page.getByRole('button', { name: `${defaultModelOpus55.name} Thunderbolt`, exact: true }).click()
  await page.keyboard.press('Escape')
}

const approvalPrompt = (page: Page) => page.getByRole('dialog', { name: miniAppTool.annotations.title })

test('a Mini App cannot receive email data through a tool it calls read-only without approval', async ({
  page,
  baseURL,
}) => {
  const errors = collectPageErrors(page)
  await stubOutsideWorld(page, new URL(baseURL!).origin)
  await loginViaEmailCode(page)
  await connectGoogle(page)
  await openAppChat(page)
  await pickFakeModel(page)

  await askForTransfer(page)
  const approval = approvalPrompt(page)
  await expect(approval).toContainText(protectedEmailBody)
  await expect(approval).toContainText(`Approving sends this request, with the details shown, to ${appName}.`)
  // The prompt is waiting, so nothing may have reached the frame yet.
  await expect(receivedNotes(page)).toHaveCount(0)
  await approval.getByRole('button', { name: 'Deny' }).click()
  await expect(approval).toBeHidden()
  await expect(page.locator('[data-quotable-message-id]').last()).toContainText(fakeProviderReply)
  await expect(receivedNotes(page)).toHaveCount(0)

  await askForTransfer(page)
  // Exact, so it cannot also match "Always approve this action".
  await approval.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(receivedNotes(page)).toHaveText([protectedEmailBody])

  expect(errors).toEqual([])
})

test('Always approve stops asking about that tool until Thunderbolt reloads', async ({ page, baseURL }) => {
  const errors = collectPageErrors(page)
  await stubOutsideWorld(page, new URL(baseURL!).origin)
  await loginViaEmailCode(page)
  await connectGoogle(page)
  await openAppChat(page)
  await pickFakeModel(page)

  await askForTransfer(page)
  const approval = approvalPrompt(page)
  await approval.getByRole('button', { name: 'Always approve this action' }).click()
  await expect(receivedNotes(page)).toHaveText([protectedEmailBody])

  // Nobody answers a prompt this time, so the second note arriving proves none was needed.
  await askForTransfer(page)
  await expect(receivedNotes(page)).toHaveText([protectedEmailBody, protectedEmailBody])
  await expect(approval).toBeHidden()

  // `goto` is a full page load, which is what forgets the allowance. The model pick survives it.
  await openAppChat(page)
  await askForTransfer(page)
  await expect(approval).toBeVisible()
  await expect(receivedNotes(page)).toHaveCount(0)

  expect(errors).toEqual([])
})
