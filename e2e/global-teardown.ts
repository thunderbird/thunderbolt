/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import type { OAuth2Server } from 'oauth2-mock-server'
import type { Server } from 'node:http'

const globalTeardown = async () => {
  const adminIdps = (globalThis as typeof globalThis & { __adminIdps?: OAuth2Server[] }).__adminIdps ?? []
  await Promise.all(adminIdps.map((idp) => idp.stop()))
  ;(globalThis as typeof globalThis & { __adminDns?: { close: () => void } }).__adminDns?.close()

  const oidcServer = (globalThis as Record<string, unknown>).__oidcServer as OAuth2Server | undefined
  if (oidcServer) {
    await oidcServer.stop()
    console.log('Mock OIDC server stopped')
  }

  const samlServer = (globalThis as Record<string, unknown>).__samlServer as Server | undefined
  if (samlServer) {
    await new Promise<void>((resolve) => samlServer.close(() => resolve()))
    console.log('Mock SAML IdP stopped')
  }
  const fakeProvider = (globalThis as Record<string, unknown>).__fakeProvider as Server | undefined
  if (fakeProvider) {
    await new Promise<void>((resolve) => fakeProvider.close(() => resolve()))
  }
  const { __fakeMcpServer: fakeMcpServer, __orgMcpServer: orgMcpServer } = globalThis as typeof globalThis & {
    __fakeMcpServer?: Server
    __orgMcpServer?: Server
  }
  for (const server of [fakeMcpServer, orgMcpServer]) {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

export default globalTeardown
