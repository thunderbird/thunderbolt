/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createAdminApp } from '@/admin-server'
import { createBrandingAssets } from '@/branding/assets'
import { setCurrentBranding } from '@/branding/current'
import { recordingLogger } from '@/test-utils/branding'
import { adminApiKeyConfigId, createAuth } from '@/auth/auth'
import { getSettings } from '@/config/settings'
import { session as sessionTable, user } from '@/db/schema'
import { adminApiKeyPermissions } from '@/identity/admin-macro'
import { signAdminPass } from '@/identity/admin-pass'
import { eq } from 'drizzle-orm'
import { authHeaders, createTestApp, e2eDnsLookup, type TestAppHandle } from './e2e'

const silentLogger = { info: () => {} }

const isAdminPath = (url: string) => new URL(url).pathname.startsWith('/v1/admin/')

/**
 * The admin server's request for `request`: an app bearer token becomes a pass for that token's
 * session, as the admin client holds once it has minted one. The pass is signed here without the
 * mint's role check, so the admin server's own checks are the ones a test exercises: a member who
 * isn't an admin reaches it with a pass, as one demoted after minting would. A token with no live
 * session row stays as it is, and the admin server refuses it.
 */
const withPass = async (harness: TestAppHandle, request: Request) => {
  const token = request.headers.get('authorization')?.match(/^Bearer ([^.\s]+)\.\S+$/)?.[1]
  if (!token) {
    return request
  }
  const [row] = await harness.db
    .select({ id: sessionTable.id, userId: sessionTable.userId })
    .from(sessionTable)
    .where(eq(sessionTable.token, decodeURIComponent(token)))
  if (!row) {
    return request
  }
  const { pass } = await signAdminPass({ userId: row.userId, sessionId: row.id }, getSettings())
  const headers = new Headers(request.headers)
  headers.set('authorization', `Bearer ${pass}`)
  return new Request(request, { headers })
}

/**
 * `createTestApp`, with the admin server on the same database: `app.handle` sends `/v1/admin/*` to
 * the admin app (through `withPass`) and everything else to the public app, so a test written
 * against one app keeps its requests. Test the admin server's credential handling on
 * `createAdminApp` directly, not through this.
 */
export const createAdminTestApp = async (options: Parameters<typeof createTestApp>[0] = {}): Promise<TestAppHandle> => {
  const harness = await createTestApp(options)
  const adminApp = await createAdminApp({
    database: harness.db,
    logger: silentLogger,
    upstream: { fetchFn: options.fetchFn, dnsLookup: options.dnsLookup ?? e2eDnsLookup },
    // A branding save starts font downloads; a test's fetch answers them, and the default is offline.
    branding: {
      assets: createBrandingAssets(harness.db),
      fontDownloads: {
        fetchFn: options.fetchFn ?? (async () => new Response('', { status: 503 })),
        logger: recordingLogger(),
        schedule: () => {},
      },
    },
  })
  const publicApp = harness.app
  const app = {
    handle: async (request: Request) =>
      isAdminPath(request.url) ? adminApp.handle(await withPass(harness, request)) : publicApp.handle(request),
    /** The admin server's routes, for a test that lists them. */
    routes: adminApp.routes,
    listen: publicApp.listen.bind(publicApp),
    stop: publicApp.stop.bind(publicApp),
    get server() {
      return publicApp.server
    },
  }
  return {
    ...harness,
    app,
    // The branding refresh a save runs sets the process-wide snapshot; later tests must not see it.
    cleanup: async () => {
      setCurrentBranding(undefined)
      await harness.cleanup()
    },
  }
}

/** Issue an admin API key to the harness's user, as `POST /v1/admin/api-keys` does, whatever their role. */
export const createAdminApiKey = async (harness: TestAppHandle, name: string) => {
  const created = await createAuth(harness.db, {}, { adminApiKeys: true }).api.createApiKey({
    body: {
      configId: adminApiKeyConfigId,
      userId: await harnessUserId(harness),
      name,
      permissions: adminApiKeyPermissions,
    },
  })
  return { id: created.id, key: created.key }
}

/** The harness user's id. */
export const harnessUserId = async (harness: TestAppHandle) => {
  const [row] = await harness.db.select({ id: user.id }).from(user).where(eq(user.email, harness.email))
  return row.id
}

/** The id of the session behind the harness's bearer token. */
export const currentSessionId = async (harness: TestAppHandle) => {
  const [row] = await harness.db
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(eq(sessionTable.token, harness.bearerToken.split('.')[0]))
  return row.id
}

/** A personal API key for the harness's user, made through the public `/api-key/create` as a client would. */
export const createPersonalApiKey = async (harness: TestAppHandle, name: string) => {
  const created = await harness.app.handle(
    new Request('http://localhost/v1/api/auth/api-key/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders(harness.bearerToken) },
      body: JSON.stringify({ name }),
    }),
  )
  return (await created.json()) as { id: string; key: string }
}
